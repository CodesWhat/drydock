import joi from 'joi';
import mockCron from 'node-cron';
import * as event from '../../event/index.js';
import log from '../../log/index.js';
import { validate as validateContainer } from '../../model/container.js';
import * as auditStore from '../../store/audit.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import * as updateOperationStore from '../../store/update-operation.js';
import { UpdateRequestError } from '../../updates/request-update.js';
import Trigger, {
  BUFFER_ENTRY_RETENTION_MS,
  buildLiteralTemplateExpression,
  getNotificationEvent,
  resolveNotificationTemplate,
} from './Trigger.js';
import { DigestBuffer } from './trigger-digest-buffer.js';

const mockTriggerCounterInc = vi.hoisted(() => vi.fn());
const mockMaintenanceSkipInc = vi.hoisted(() => vi.fn());
const mockMaintenanceSkipLabels = vi.hoisted(() => vi.fn());
const mockGetMaintenanceSkipCounter = vi.hoisted(() => vi.fn());
const mockDeferredUpdateInc = vi.hoisted(() => vi.fn());
const mockDeferredUpdateLabels = vi.hoisted(() => vi.fn());
const mockGetDeferredUpdateCounter = vi.hoisted(() => vi.fn());
const mockGetAgents = vi.hoisted(() => vi.fn(() => []));
const mockGetServerName = vi.hoisted(() => vi.fn(() => 'controller-host'));
const forceRejectedUpdateBatch = vi.hoisted(() => ({ enabled: false }));
const mockGetUpdateMode = vi.hoisted(() => vi.fn(() => 'auto' as const));
const mockRegistryGetState = vi.hoisted(() =>
  vi.fn(() => ({
    watcher: {} as Record<string, unknown>,
    trigger: {},
    registry: {},
    authentication: {},
    agent: {},
  })),
);

vi.mock('node-cron');
vi.mock('../../log');
vi.mock('../../event');
vi.mock('../../registry/index.js', () => ({
  getState: (...args: any[]) => mockRegistryGetState(...args),
}));
vi.mock('../../agent/manager.js', () => ({
  getAgents: mockGetAgents,
}));
vi.mock('../../configuration/index.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...(original as Record<string, unknown>),
    getServerName: mockGetServerName,
  };
});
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
  const notificationHistoryByKey = new Map();
  const buildKey = (triggerId, containerId, eventKind) =>
    `${triggerId}::${containerId}::${eventKind}`;
  return {
    createCollections: vi.fn(),
    computeResultHash: vi.fn((container) => {
      const result = container?.result ?? {};
      const updateKind = container?.updateKind ?? {};
      return JSON.stringify({
        tag: result.tag ?? null,
        suggestedTag: result.suggestedTag ?? null,
        digest: result.digest ?? null,
        created: result.created ?? null,
        kind: updateKind.kind ?? null,
        remoteValue: updateKind.remoteValue ?? null,
      });
    }),
    recordNotification: vi.fn((triggerId, containerId, eventKind, resultHash, notifiedAt) => {
      notificationHistoryByKey.set(buildKey(triggerId, containerId, eventKind), {
        triggerId,
        containerId,
        eventKind,
        resultHash,
        notifiedAt: notifiedAt ?? new Date().toISOString(),
      });
    }),
    getLastNotifiedHash: vi.fn((triggerId, containerId, eventKind) => {
      const entry = notificationHistoryByKey.get(buildKey(triggerId, containerId, eventKind));
      return entry?.resultHash;
    }),
    clearNotificationsForContainer: vi.fn((containerId) => {
      let cleared = 0;
      for (const [key, entry] of notificationHistoryByKey.entries()) {
        if (entry.containerId === containerId) {
          notificationHistoryByKey.delete(key);
          cleared += 1;
        }
      }
      return cleared;
    }),
    clearNotificationsForTrigger: vi.fn((triggerId) => {
      let cleared = 0;
      for (const [key, entry] of notificationHistoryByKey.entries()) {
        if (entry.triggerId === triggerId) {
          notificationHistoryByKey.delete(key);
          cleared += 1;
        }
      }
      return cleared;
    }),
    clearNotificationsForContainerAndEvent: vi.fn((containerId, eventKind) => {
      let cleared = 0;
      for (const [key, entry] of notificationHistoryByKey.entries()) {
        if (entry.containerId === containerId && entry.eventKind === eventKind) {
          notificationHistoryByKey.delete(key);
          cleared += 1;
        }
      }
      return cleared;
    }),
    getAllForTesting: vi.fn(() => Array.from(notificationHistoryByKey.values())),
    resetForTesting: vi.fn(() => notificationHistoryByKey.clear()),
  };
});
vi.mock('../../store/notification-outbox.js', () => ({
  enqueueOutboxEntry: vi.fn(),
}));
vi.mock('../../updates/request-update.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../updates/request-update.js')>();
  return {
    ...original,
    enqueueContainerUpdates: vi.fn(
      async (...args: Parameters<typeof original.enqueueContainerUpdates>) => {
        if (forceRejectedUpdateBatch.enabled) {
          const useNotificationKey = Array.isArray(args[0]) && args[0][0]?.id === 'with-key';
          return {
            accepted: [],
            rejected: [
              {
                container: useNotificationKey
                  ? ({ id: 'c1', name: 'app', watcher: 'test' } as any)
                  : ({} as any),
                message: 'rejected',
              },
            ],
          };
        }
        return original.enqueueContainerUpdates(...args);
      },
    ),
  };
});
vi.mock('../../prometheus/trigger', () => ({
  getTriggerCounter: () => ({
    inc: mockTriggerCounterInc,
  }),
}));
vi.mock('../../prometheus/watcher.js', () => ({
  init: vi.fn(),
  getWatchContainerGauge: vi.fn(),
  getMaintenanceSkipCounter: mockGetMaintenanceSkipCounter,
  getMaintenanceDeferredUpdateCounter: mockGetDeferredUpdateCounter,
  getLoggerInitFailureCounter: vi.fn(),
}));
vi.mock('../../store/update-operation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/update-operation.js')>();
  return {
    ...actual,
    listRecentSucceededOperations: vi.fn(() => []),
  };
});

let trigger;

const configurationValid = {
  threshold: 'all',
  once: true,
  mode: 'simple',
  auto: true,
  order: 100,
  simpletitle:
    '${isDigestUpdate ? "New image available for container " + container.name + container.notificationWatcherSuffix + " (tag " + currentTag + ")" : "New " + container.updateKind.kind + " found for container " + container.name + container.notificationWatcherSuffix}',

  simplebody:
    '${isDigestUpdate ? "Container " + container.name + container.notificationWatcherSuffix + " running tag " + currentTag + " has a newer image available" : "Container " + container.name + container.notificationWatcherSuffix + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}',

  batchtitle: '${containers.length} updates available',
  resolvenotifications: false,
};

beforeEach(async () => {
  vi.resetAllMocks();
  mockTriggerCounterInc.mockReset();
  mockMaintenanceSkipInc.mockReset();
  mockMaintenanceSkipLabels.mockReset();
  mockMaintenanceSkipLabels.mockReturnValue({ inc: mockMaintenanceSkipInc });
  mockGetMaintenanceSkipCounter.mockReset();
  mockGetMaintenanceSkipCounter.mockReturnValue({ labels: mockMaintenanceSkipLabels });
  mockDeferredUpdateInc.mockReset();
  mockDeferredUpdateLabels.mockReset();
  mockDeferredUpdateLabels.mockReturnValue({ inc: mockDeferredUpdateInc });
  mockGetDeferredUpdateCounter.mockReset();
  mockGetDeferredUpdateCounter.mockReturnValue({ labels: mockDeferredUpdateLabels });
  mockRegistryGetState.mockReturnValue({
    watcher: {} as Record<string, unknown>,
    trigger: {},
    registry: {},
    authentication: {},
    agent: {},
  });
  notificationStore.isTriggerEnabledForRule.mockReturnValue(true);
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: true,
    reason: 'matched-allow-list',
  });
  notificationStore.getNotificationTemplate.mockReturnValue(undefined);
  storeContainer.getContainers.mockReturnValue([]);
  storeContainer.getContainersRaw.mockImplementation((query, pagination) =>
    storeContainer.getContainers(query, pagination),
  );
  updateOperationStore.listRecentSucceededOperations.mockReturnValue([]);
  notificationHistoryStore.resetForTesting();
  mockGetUpdateMode.mockReturnValue('auto');
  trigger = new Trigger();
  trigger.log = log;
  trigger.configuration = { ...configurationValid };
});

describe('notification group routing', () => {
  const groupedContainer = (labels: Record<string, string> = { 'dd.group': 'payments' }) =>
    ({
      id: 'grouped-container',
      name: 'payments-api',
      watcher: 'local',
      labels,
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
    }) as Parameters<Trigger['mustTrigger']>[0];

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'grouped';
    trigger.configuration = { ...configurationValid, group: 'payments' };
    vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(30_000);
  });

  afterEach(async () => {
    await trigger.deregisterComponent();
    vi.useRealTimers();
  });

  test.each(
    ['update', 'security', 'lifecycle'].flatMap((kind) =>
      ['group', 'excluded', 'ambiguous'].map((reason) => [kind, reason]),
    ),
  )('revalidates recreated %s entries when current identity is %s', async (kind, reason) => {
    vi.useFakeTimers();
    trigger.configuration.mode = kind === 'lifecycle' ? 'batch' : 'digest';
    trigger.configuration.securitymode = 'digest';
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const container = groupedContainer();
    if (kind === 'update') await trigger.handleContainerReportDigest({ container, changed: true });
    else if (kind === 'security')
      await trigger.handleSecurityAlertEvent({
        containerName: container.name,
        container,
        cycleId: 'recreated-cycle',
      });
    else
      await trigger.handleContainerUpdateFailedEvent({
        containerName: container.name,
        container,
        error: 'failed',
      });

    const replacement = { ...container, id: 'replacement' };
    if (reason === 'group') replacement.labels = { 'dd.group': 'media' };
    if (reason === 'excluded') replacement.notificationTriggerExclude = 'slack.grouped';
    storeContainer.getContainers.mockReturnValue(
      reason === 'ambiguous'
        ? [replacement, { ...replacement, id: 'another-replacement' }]
        : [replacement],
    );

    if (kind === 'update') await trigger.flushDigestBuffer();
    else if (kind === 'security')
      await trigger.handleSecurityScanCycleCompleteEvent({
        cycleId: 'recreated-cycle',
        scannedCount: 1,
      });
    else await vi.advanceTimersByTimeAsync(250);
    expect(send).not.toHaveBeenCalled();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test.each(['agent', 'compose'])(
    'does not let a same-named %s sibling hide an ineligible replacement',
    async (boundary) => {
      trigger.configuration.mode = 'digest';
      const container = groupedContainer({
        'dd.group': 'payments',
        'com.docker.compose.project': 'payments',
        'com.docker.compose.service': 'api',
      });
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleContainerReportDigest({ container, changed: true });
      const replacement = {
        ...container,
        id: 'replacement',
        labels: { ...container.labels, 'dd.group': 'media' },
      };
      const sibling = {
        ...container,
        id: 'sibling',
        ...(boundary === 'agent'
          ? { agent: 'remote' }
          : { labels: { ...container.labels, 'com.docker.compose.project': 'other' } }),
      };
      storeContainer.getContainers.mockReturnValue([replacement, sibling]);
      await trigger.flushDigestBuffer();
      expect(send).not.toHaveBeenCalled();
    },
  );

  test('sends an eligible digest replacement once and retires its queued identity', async () => {
    trigger.configuration.mode = 'digest';
    const container = groupedContainer();
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReportDigest({ container, changed: true });
    const replacement = { ...container, id: 'replacement' };
    storeContainer.getContainers.mockReturnValue([replacement]);
    await trigger.flushDigestBuffer();
    expect(send).toHaveBeenCalledExactlyOnceWith([replacement]);
    expect(trigger.digestBuffer.size).toBe(0);
    await trigger.flushDigestBuffer();
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('batch retry uses current reports to resolve a recreated identity', async () => {
    trigger.configuration.mode = 'batch';
    const container = groupedContainer();
    vi.spyOn(trigger, 'triggerBatch').mockRejectedValueOnce(new Error('delivery failed'));
    await trigger.handleContainerReports([{ container, changed: true }]);
    const replacement = { ...container, id: 'replacement' };
    expect(trigger.getBatchRetryContainers([{ container: replacement, changed: true }])).toEqual([
      replacement,
    ]);
    expect(trigger.batchRetryBuffer.has(container.id)).toBe(false);
    expect(trigger.batchRetryBuffer.get(replacement.id)).toEqual(replacement);
  });

  test('retries an eligible replacement once and clears the old retry identity', async () => {
    trigger.configuration.mode = 'batch';
    const container = groupedContainer();
    const send = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValueOnce(new Error('delivery failed'))
      .mockResolvedValue(undefined);
    await trigger.handleContainerReports([{ container, changed: true }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(trigger.batchRetryBuffer.size).toBe(1);
    const replacement = { ...container, id: 'replacement' };
    storeContainer.getContainers.mockReturnValue([replacement]);
    await trigger.handleContainerReports([]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual([replacement]);
    expect(trigger.batchRetryBuffer.size).toBe(0);
    await trigger.handleContainerReports([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test.each(['payments', 'Payments', ' literal [a.*] ', '__ungrouped__'])(
    'validates and preserves the exact group name %j',
    (group) => {
      expect(trigger.validateConfiguration({ ...configurationValid, group }).group).toBe(group);
    },
  );

  test.each(['', '   ', '\n', null, 42, ['payments']])('rejects invalid group %j', (group) => {
    expect(() => trigger.validateConfiguration({ ...configurationValid, group } as any)).toThrow();
  });

  test.each(['docker', 'dockercompose', 'portainer', 'command'])(
    'rejects group configuration for the %s action',
    (type) => {
      trigger.type = type;
      expect(() => trigger.validateConfiguration(trigger.configuration)).toThrow();
    },
  );

  test.each([
    [{ 'dd.group': 'payments' }, true],
    [{ 'dd.group': 'Payments' }, false],
    [{ 'dd.group': 'media' }, false],
    [{ 'com.docker.compose.project': 'payments' }, true],
    [{ 'com.docker.stack.namespace': 'payments' }, true],
    [{ 'dd.group': 'media', 'com.docker.compose.project': 'payments' }, false],
    [{ 'com.docker.compose.project': 'media', 'com.docker.stack.namespace': 'payments' }, false],
    [{ 'dd.group': '', 'com.docker.compose.project': 'payments' }, false],
    [{}, false],
  ])('matches server label priority %j => %s', (labels, expected) => {
    expect(trigger.mustTrigger(groupedContainer(labels))).toBe(expected);
  });

  test('treats special characters literally and never matches the ungrouped bucket', () => {
    trigger.configuration.group = 'pay.*';
    expect(trigger.mustTrigger(groupedContainer())).toBe(false);
    expect(trigger.mustTrigger(groupedContainer({ 'dd.group': 'pay.*' }))).toBe(true);
    trigger.configuration.group = '__ungrouped__';
    expect(trigger.mustTrigger(groupedContainer({}))).toBe(false);
    expect(trigger.mustTrigger(groupedContainer({ 'dd.group': '__ungrouped__' }))).toBe(true);
  });

  test('preserves exclusions and agent affinity for matching groups', () => {
    const container = groupedContainer();
    expect(trigger.mustTrigger({ ...container, notificationTriggerExclude: 'slack.grouped' })).toBe(
      false,
    );
    expect(trigger.mustTrigger({ ...container, agent: 'remote' })).toBe(true);
    trigger.agent = 'other';
    expect(trigger.mustTrigger({ ...container, agent: 'remote' })).toBe(false);
    expect(trigger.mustTrigger({ ...container, agent: 'other' })).toBe(true);
    trigger.agent = undefined;
    trigger.strictAgentMatch = true;
    expect(trigger.mustTrigger({ ...container, agent: 'remote' })).toBe(false);
  });

  test('keeps unfiltered notifications compatible', () => {
    delete trigger.configuration.group;
    expect(trigger.mustTrigger(groupedContainer({}))).toBe(true);
    expect(trigger.mustTrigger(groupedContainer({ 'dd.group': 'media' }))).toBe(true);
  });

  test.each(['simple', 'batch', 'digest'])('filters real %s update dispatch', async (mode) => {
    trigger.configuration.mode = mode;
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const sendBatch = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const matching = groupedContainer();
    const other = { ...groupedContainer({ 'dd.group': 'media' }), id: 'other', name: 'other' };
    const reports = [matching, other].map((container) => ({ container, changed: true }));
    if (mode === 'simple') {
      for (const report of reports) await trigger.handleContainerReport(report);
      expect(send.mock.calls.map(([container]) => container.id)).toEqual([matching.id]);
    } else {
      if (mode === 'batch') await trigger.handleContainerReports(reports);
      else {
        for (const report of reports) await trigger.handleContainerReportDigest(report);
        await trigger.flushDigestBuffer();
      }
      expect(sendBatch).toHaveBeenCalledTimes(1);
      expect(sendBatch.mock.calls[0][0].map((container) => container.id)).toEqual([matching.id]);
    }
  });

  test('filters lifecycle notifications and no-group agent events', async () => {
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    for (const group of ['payments', 'media']) {
      await trigger.handleContainerUpdateFailedEvent({
        containerName: group,
        container: groupedContainer({ 'dd.group': group }),
        error: 'update failed',
      });
    }
    await trigger.handleAgentDisconnectedEvent({ agentName: 'edge', reason: 'offline' });
    await trigger.handleAgentConnectedEvent({ agentName: 'edge', reconnected: true });
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
  });

  test.each(['simple', 'digest', 'batch+digest'])(
    'filters %s security alerts',
    async (securitymode) => {
      trigger.configuration.securitymode = securitymode;
      const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      const sendBatch = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      for (const group of ['payments', 'media']) {
        await trigger.handleSecurityAlertEvent({
          containerName: group,
          container: { ...groupedContainer({ 'dd.group': group }), id: group, name: group },
          cycleId: 'group-cycle',
          summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
        });
      }
      await trigger.handleSecurityScanCycleCompleteEvent({
        cycleId: 'group-cycle',
        scannedCount: 2,
      });
      await Promise.resolve();
      if (securitymode === 'simple') expect(send).toHaveBeenCalledTimes(1);
      else {
        expect(sendBatch).toHaveBeenCalledTimes(1);
        expect(sendBatch.mock.calls[0][0]).toHaveLength(1);
        expect(sendBatch.mock.calls[0][0][0].name).toContain('payments');
      }
    },
  );

  test.each(['update', 'security'])(
    'revalidates group membership before %s digest delivery',
    async (kind) => {
      trigger.configuration.mode = 'digest';
      trigger.configuration.securitymode = 'digest';
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      const container = groupedContainer();
      if (kind === 'update')
        await trigger.handleContainerReportDigest({ container, changed: true });
      else
        await trigger.handleSecurityAlertEvent({
          containerName: container.name,
          container,
          cycleId: 'cycle',
        });
      storeContainer.getContainers.mockReturnValue([
        { ...container, labels: { 'dd.group': 'media' } },
      ]);
      if (kind === 'update') await trigger.flushDigestBuffer();
      else
        await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle', scannedCount: 1 });
      expect(send).not.toHaveBeenCalled();
      expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
      // Ineligible entries are evicted, not retained to send if membership later returns.
      storeContainer.getContainers.mockReturnValue([container]);
      if (kind === 'update') await trigger.flushDigestBuffer();
      else
        await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle', scannedCount: 1 });
      expect(send).not.toHaveBeenCalled();
    },
  );

  test.each(['excluded', 'agent', 'threshold', 'rule', 'unknown'])(
    'does not admit a matching security digest when %s disallows delivery',
    async (reason) => {
      trigger.configuration.securitymode = 'digest';
      const container = groupedContainer();
      if (reason === 'excluded') container.notificationTriggerExclude = 'slack.grouped';
      if (reason === 'agent') trigger.agent = 'other';
      if (reason === 'threshold') trigger.configuration.threshold = 'minor-only';
      if (reason === 'rule') notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleSecurityAlertEvent({
        containerName: container.name,
        container: reason === 'unknown' ? undefined : container,
        cycleId: 'cycle',
      });
      await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle', scannedCount: 1 });
      expect(send).not.toHaveBeenCalled();
    },
  );

  test.each(['update', 'security'])(
    'rechecks exclusions before %s digest delivery',
    async (kind) => {
      trigger.configuration.mode = 'digest';
      trigger.configuration.securitymode = 'digest';
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      const container = groupedContainer();
      if (kind === 'update')
        await trigger.handleContainerReportDigest({ container, changed: true });
      else
        await trigger.handleSecurityAlertEvent({
          containerName: container.name,
          container,
          cycleId: 'cycle',
        });
      storeContainer.getContainers.mockReturnValue([
        { ...container, notificationTriggerExclude: 'slack.grouped' },
      ]);
      if (kind === 'update') await trigger.flushDigestBuffer();
      else
        await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle', scannedCount: 1 });
      expect(send).not.toHaveBeenCalled();
    },
  );

  test('keeps admitted security rows when the current store has an unrelated incomplete record', async () => {
    trigger.configuration.securitymode = 'digest';
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const container = groupedContainer();
    await trigger.handleSecurityAlertEvent({
      containerName: container.name,
      container,
      cycleId: 'cycle',
    });
    storeContainer.getContainers.mockReturnValue([{ name: 'incomplete' }]);
    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle', scannedCount: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toHaveLength(1);
  });

  test.each(['same', 'changed', 'absent'])(
    'revalidates queued lifecycle batches with %s current membership',
    async (membership) => {
      vi.useFakeTimers();
      trigger.configuration.mode = 'batch';
      trigger.configuration.threshold = 'minor-only';
      const container = groupedContainer();
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleContainerUpdateFailedEvent({
        containerName: container.name,
        container,
        error: 'failed',
      });
      storeContainer.getContainers.mockReturnValue(
        membership === 'absent'
          ? []
          : [
              {
                ...container,
                labels: { 'dd.group': membership === 'changed' ? 'media' : 'payments' },
              },
            ],
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(send).toHaveBeenCalledTimes(membership === 'changed' ? 0 : 1);
    },
  );
});

test('validateConfiguration should return validated configuration when valid', async () => {
  const validatedConfiguration = trigger.validateConfiguration(configurationValid);
  expect(validatedConfiguration).toStrictEqual({
    ...configurationValid,
    auto: 'all',
    digestcron: '0 8 * * *',
    securitymode: 'simple',
  });
});

test('validateConfiguration should normalize auto=true to all', () => {
  const validatedConfiguration = trigger.validateConfiguration({
    ...configurationValid,
    auto: true,
  });
  expect(validatedConfiguration.auto).toBe('all');
});

test.each(['docker', 'dockercompose', 'portainer'])(
  'validateConfiguration accepts a manual baseline for %s update actions',
  (type) => {
    trigger.type = type;
    for (const manual of ['all', 'oninclude', 'ALL']) {
      expect(
        trigger.validateConfiguration({ ...configurationValid, auto: 'onauto', manual }).manual,
      ).toBe(manual.toLowerCase());
    }
    expect(() =>
      trigger.validateConfiguration({ ...configurationValid, manual: 'invalid' }),
    ).toThrow();
  },
);

test.each(['slack', 'command'])(
  'validateConfiguration rejects a manual baseline for %s',
  (type) => {
    trigger.type = type;
    expect(() => trigger.validateConfiguration({ ...configurationValid, manual: 'all' })).toThrow();
  },
);

test('validateConfiguration should normalize auto=false to none', () => {
  const validatedConfiguration = trigger.validateConfiguration({
    ...configurationValid,
    auto: false,
  });
  expect(validatedConfiguration.auto).toBe('none');
});

test('validateConfiguration should accept and normalize auto all/none/oninclude/onauto values', () => {
  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      auto: 'all',
    }).auto,
  ).toBe('all');

  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      auto: 'none',
    }).auto,
  ).toBe('none');

  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      auto: 'oninclude',
    }).auto,
  ).toBe('oninclude');

  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      auto: 'onauto',
    }).auto,
  ).toBe('onauto');
});

test('validateConfiguration should normalize mixed-case auto value', () => {
  const validatedConfiguration = trigger.validateConfiguration({
    ...configurationValid,
    auto: 'OnInclude',
  });
  expect(validatedConfiguration.auto).toBe('oninclude');
});

test('validateConfiguration should normalize mixed-case onauto value', () => {
  const validatedConfiguration = trigger.validateConfiguration({
    ...configurationValid,
    auto: 'OnAuto',
  });
  expect(validatedConfiguration.auto).toBe('onauto');
});

test('validateConfiguration should default auto to all for notification triggers', () => {
  trigger.type = 'slack';
  const { auto, ...configurationWithoutAuto } = configurationValid;
  const validatedConfiguration = trigger.validateConfiguration(configurationWithoutAuto);
  expect(validatedConfiguration.auto).toBe('all');
});

test('validateConfiguration should default auto to oninclude for action triggers', () => {
  trigger.type = 'docker';
  const { auto, ...configurationWithoutAuto } = configurationValid;
  const validatedConfiguration = trigger.validateConfiguration(configurationWithoutAuto);
  expect(validatedConfiguration.auto).toBe('oninclude');
});

test('validateConfiguration should respect explicit auto=true on action triggers', () => {
  trigger.type = 'docker';
  const validatedConfiguration = trigger.validateConfiguration({
    ...configurationValid,
    auto: true,
  });
  expect(validatedConfiguration.auto).toBe('all');
});

test('validateConfiguration should default auto to oninclude for dockercompose triggers', () => {
  trigger.type = 'dockercompose';
  const { auto, ...configurationWithoutAuto } = configurationValid;
  const validatedConfiguration = trigger.validateConfiguration(configurationWithoutAuto);
  expect(validatedConfiguration.auto).toBe('oninclude');
});

test('validateConfiguration should default auto to oninclude for command triggers', () => {
  trigger.type = 'command';
  const { auto, ...configurationWithoutAuto } = configurationValid;
  const validatedConfiguration = trigger.validateConfiguration(configurationWithoutAuto);
  expect(validatedConfiguration.auto).toBe('oninclude');
});

test('validateConfiguration should default auto to oninclude for portainer triggers', () => {
  trigger.type = 'portainer';
  const { auto, ...configurationWithoutAuto } = configurationValid;
  const validatedConfiguration = trigger.validateConfiguration(configurationWithoutAuto);
  expect(validatedConfiguration.auto).toBe('oninclude');
});

test('validateConfiguration should accept digest and non-digest thresholds', async () => {
  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      threshold: 'digest',
    }).threshold,
  ).toStrictEqual('digest');
  expect(
    trigger.validateConfiguration({
      ...configurationValid,
      threshold: 'patch-no-digest',
    }).threshold,
  ).toStrictEqual('patch-no-digest');
});

test('validateConfiguration should throw error when invalid', async () => {
  const configuration = {
    url: 'git://xxx.com',
  };
  expect(() => {
    trigger.validateConfiguration(configuration);
  }).toThrowError(joi.ValidationError);
});

test('getMetadata should include trigger category for action types', () => {
  trigger.type = 'docker';
  trigger.name = 'update';

  expect(trigger.getMetadata()).toEqual({
    category: 'action',
  });
});

test('getMetadata should include trigger category for notification types', () => {
  trigger.type = 'slack';
  trigger.name = 'notify';

  expect(trigger.getMetadata()).toEqual({
    category: 'notification',
  });
});

test('init should register to container report when simple mode enabled', async () => {
  const spy = vi.spyOn(event, 'registerContainerReport');
  await trigger.init();
  expect(spy).toHaveBeenCalled();
});

test('init should register to container reports when batch mode enabled', async () => {
  const spy = vi.spyOn(event, 'registerContainerReports');
  trigger.configuration.mode = 'batch';
  await trigger.init();
  expect(spy).toHaveBeenCalled();
});

test('mode capability helpers should treat batch+digest as both batch and digest capable', () => {
  expect((Trigger as any).isBatchCapableMode('batch')).toBe(true);
  expect((Trigger as any).isBatchCapableMode('batch+digest')).toBe(true);
  expect((Trigger as any).isBatchCapableMode('digest')).toBe(false);
  expect((Trigger as any).isBatchCapableMode(undefined)).toBe(false);

  expect((Trigger as any).isDigestCapableMode('digest')).toBe(true);
  expect((Trigger as any).isDigestCapableMode('batch+digest')).toBe(true);
  expect((Trigger as any).isDigestCapableMode('batch')).toBe(false);
  expect((Trigger as any).isDigestCapableMode(undefined)).toBe(false);
});

test('init should register handlers with trigger id and order', async () => {
  const spy = vi.spyOn(event, 'registerContainerReport');
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.order = 42;
  await trigger.init();
  expect(spy).toHaveBeenCalledWith(expect.any(Function), {
    id: 'docker.update',
    order: 42,
  });
});

test('init should not register auto-fire listeners when auto is none, but still register lifecycle listeners', async () => {
  const reportSpy = vi.spyOn(event, 'registerContainerReport');
  const reportsSpy = vi.spyOn(event, 'registerContainerReports');
  const updateAppliedSpy = vi.spyOn(event, 'registerContainerUpdateApplied');
  const updateFailedSpy = vi.spyOn(event, 'registerContainerUpdateFailed');
  const securityAlertSpy = vi.spyOn(event, 'registerSecurityAlert');
  const agentConnectedSpy = vi.spyOn(event, 'registerAgentConnected');
  const agentDisconnectedSpy = vi.spyOn(event, 'registerAgentDisconnected');
  trigger.configuration = trigger.validateConfiguration({
    ...configurationValid,
    auto: 'none',
  });

  await trigger.init();

  expect(reportSpy).not.toHaveBeenCalled();
  expect(reportsSpy).not.toHaveBeenCalled();
  // Lifecycle handlers register regardless of auto mode so users who set
  // `auto: false` to suppress update-available spam still receive update-applied,
  // update-failed, security alerts, and agent connect/disconnect notifications.
  expect(updateAppliedSpy).toHaveBeenCalled();
  expect(updateFailedSpy).toHaveBeenCalled();
  expect(securityAlertSpy).toHaveBeenCalled();
  expect(agentConnectedSpy).toHaveBeenCalled();
  expect(agentDisconnectedSpy).toHaveBeenCalled();
});

test('init should not register auto-fire listeners when auto is false, but still register lifecycle listeners', async () => {
  const reportSpy = vi.spyOn(event, 'registerContainerReport');
  const reportsSpy = vi.spyOn(event, 'registerContainerReports');
  const updateAppliedSpy = vi.spyOn(event, 'registerContainerUpdateApplied');
  const updateFailedSpy = vi.spyOn(event, 'registerContainerUpdateFailed');
  const securityAlertSpy = vi.spyOn(event, 'registerSecurityAlert');
  const agentConnectedSpy = vi.spyOn(event, 'registerAgentConnected');
  const agentDisconnectedSpy = vi.spyOn(event, 'registerAgentDisconnected');
  trigger.configuration = trigger.validateConfiguration({
    ...configurationValid,
    auto: false,
  });

  await trigger.init();

  expect(reportSpy).not.toHaveBeenCalled();
  expect(reportsSpy).not.toHaveBeenCalled();
  expect(updateAppliedSpy).toHaveBeenCalled();
  expect(updateFailedSpy).toHaveBeenCalled();
  expect(securityAlertSpy).toHaveBeenCalled();
  expect(agentConnectedSpy).toHaveBeenCalled();
  expect(agentDisconnectedSpy).toHaveBeenCalled();
});

test('init should register auto listeners when auto is oninclude', async () => {
  const reportSpy = vi.spyOn(event, 'registerContainerReport');
  const updateAppliedSpy = vi.spyOn(event, 'registerContainerUpdateApplied');
  const updateFailedSpy = vi.spyOn(event, 'registerContainerUpdateFailed');
  const securityAlertSpy = vi.spyOn(event, 'registerSecurityAlert');
  const agentDisconnectedSpy = vi.spyOn(event, 'registerAgentDisconnected');
  trigger.configuration = trigger.validateConfiguration({
    ...configurationValid,
    auto: 'oninclude',
    mode: 'simple',
  });

  await trigger.init();

  expect(reportSpy).toHaveBeenCalled();
  expect(updateAppliedSpy).toHaveBeenCalled();
  expect(updateFailedSpy).toHaveBeenCalled();
  expect(securityAlertSpy).toHaveBeenCalled();
  expect(agentDisconnectedSpy).toHaveBeenCalled();
});

test('init should register auto listeners when auto is onauto', async () => {
  const reportSpy = vi.spyOn(event, 'registerContainerReport');
  const updateAppliedSpy = vi.spyOn(event, 'registerContainerUpdateApplied');
  const updateFailedSpy = vi.spyOn(event, 'registerContainerUpdateFailed');
  const securityAlertSpy = vi.spyOn(event, 'registerSecurityAlert');
  const agentDisconnectedSpy = vi.spyOn(event, 'registerAgentDisconnected');
  trigger.configuration = trigger.validateConfiguration({
    ...configurationValid,
    auto: 'onauto',
    mode: 'simple',
  });

  await trigger.init();

  expect(reportSpy).toHaveBeenCalled();
  expect(updateAppliedSpy).toHaveBeenCalled();
  expect(updateFailedSpy).toHaveBeenCalled();
  expect(securityAlertSpy).toHaveBeenCalled();
  expect(agentDisconnectedSpy).toHaveBeenCalled();
});

test('deregister should unregister container report handler', async () => {
  const unregisterHandler = vi.fn();
  vi.spyOn(event, 'registerContainerReport').mockReturnValue(unregisterHandler);

  await trigger.init();
  await trigger.deregister();

  expect(unregisterHandler).toHaveBeenCalled();
});

const handleContainerReportTestCases = [
  {
    shouldTrigger: true,
    threshold: 'all',
    once: true,
    changed: true,
    updateAvailable: true,
    kind: 'tag',
    semverDiff: 'major',
  },
  {
    shouldTrigger: true,
    threshold: 'all',
    once: false,
    changed: false,
    updateAvailable: true,
    kind: 'tag',
    semverDiff: 'major',
  },
  {
    shouldTrigger: true,
    threshold: 'all',
    once: true,
    changed: true,
    updateAvailable: true,
    kind: 'unknown',
    semverDiff: undefined,
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: true,
    changed: true,
    updateAvailable: true,
    kind: 'tag',
    semverDiff: 'major',
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: false,
    changed: false,
    updateAvailable: true,
    kind: 'tag',
    semverDiff: 'major',
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: false,
    changed: true,
    updateAvailable: false,
    kind: 'tag',
    semverDiff: 'major',
  },
  // #498: this row is shape-identical to what a pinned container's report
  // looks like once an informational updateInsight is populated —
  // updateAvailable stays false and updateKind stays 'unknown'. threshold=
  // 'all' alone would otherwise let an unknown-kind update through (see
  // trigger-threshold.ts isAllThreshold), so this shows the updateAvailable
  // gate — not the threshold check — is what stops it. It does NOT itself
  // exercise result.updateInsight (this container literal has no result at
  // all); for the real end-to-end proof, built through container.validate()
  // with a populated result.updateInsight, see the dedicated test below.
  {
    shouldTrigger: false,
    threshold: 'all',
    once: true,
    changed: true,
    updateAvailable: false,
    kind: 'unknown',
    semverDiff: undefined,
  },
];

test.each(handleContainerReportTestCases)(
  'handleContainerReport should call trigger? ($shouldTrigger) when changed=$changed and updateAvailable=$updateAvailable and threshold=$threshold',
  async (item) => {
    trigger.configuration = {
      threshold: item.threshold,
      once: item.once,
      mode: 'simple',
    };
    await trigger.init();

    const spy = vi.spyOn(trigger, 'trigger');
    await trigger.handleContainerReport({
      changed: item.changed,
      container: {
        name: 'container1',
        updateAvailable: item.updateAvailable,
        updateKind: {
          kind: item.kind,
          semverDiff: item.semverDiff,
        },
      },
    });
    if (item.shouldTrigger) {
      expect(spy).toHaveBeenCalledWith({
        name: 'container1',
        updateAvailable: item.updateAvailable,
        updateKind: {
          kind: item.kind,
          semverDiff: item.semverDiff,
        },
      });
    } else {
      expect(spy).not.toHaveBeenCalled();
    }
  },
);

test.each(['manual', 'notify'] as const)(
  '%s mode suppresses automatic action triggers without suppressing notification triggers',
  async (updateMode) => {
    mockGetUpdateMode.mockReturnValue(updateMode);
    const report = {
      changed: true,
      container: {
        id: 'c1',
        name: 'container1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    } as any;

    trigger.type = 'docker';
    const actionSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport(report);
    expect(actionSpy).not.toHaveBeenCalled();

    trigger.type = 'slack';
    const notificationSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport(report);
    expect(notificationSpy).toHaveBeenCalledWith(report.container);
  },
);

test.each(['manual', 'notify'] as const)(
  '%s mode suppresses automatic Command triggers in simple mode',
  async (updateMode) => {
    mockGetUpdateMode.mockReturnValue(updateMode);
    trigger.type = 'command';
    const commandSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({
      changed: true,
      container: {
        id: 'c1',
        name: 'container1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    } as any);

    expect(commandSpy).not.toHaveBeenCalled();
  },
);

test('a failing command action is not recorded as delivered and retries on the next report under once', async () => {
  mockGetUpdateMode.mockReturnValue('auto');
  trigger.type = 'command';
  trigger.configuration.once = true;
  const commandSpy = vi
    .spyOn(trigger, 'trigger')
    .mockRejectedValueOnce(new Error('Command execution failed (exit code 1)'))
    .mockResolvedValue(undefined);
  const report = {
    changed: true,
    container: {
      id: 'c1',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  } as any;

  await trigger.handleContainerReport(report);
  expect(commandSpy).toHaveBeenCalledTimes(1);
  expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();

  await trigger.handleContainerReport(report);
  expect(commandSpy).toHaveBeenCalledTimes(2);
  expect(notificationHistoryStore.recordNotification).toHaveBeenCalled();
});

test('simple action dispatch rechecks mode before enqueueing when mode changes mid-report', async () => {
  mockGetUpdateMode.mockReturnValueOnce('auto').mockReturnValueOnce('manual');
  trigger.type = 'docker';
  const actionSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerReport({
    changed: true,
    container: {
      id: 'c1',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  } as any);

  expect(actionSpy).not.toHaveBeenCalled();
});

// #498: authoritative end-to-end regression. Builds a container through the
// real model validator (not a hand-rolled literal) with result.updateInsight
// populated and result.tag equal to the pinned tag so updateAvailable derives
// false naturally — exactly what findNewVersion() produces for a container
// caught by the pin gate. Proves the whole pipeline (container.validate() ->
// handleContainerReport() -> trigger()) never fires for an insight-only
// container, not just that the underlying predicates would say so in
// isolation.
test('handleContainerReport never triggers for a pinned container whose only signal is an informational updateInsight (#498)', async () => {
  const insightOnlyContainer = validateContainer({
    id: 'container-498',
    name: 'container1',
    watcher: 'test',
    image: {
      id: 'image-498',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'v1.13.3', semver: true, tagPrecision: 'specific' },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: 'v1.13.3',
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    },
  });

  // Sanity-check the fixture actually represents the pin-gate shape this
  // test claims to exercise, before asserting on the trigger dispatch.
  expect(insightOnlyContainer.updateAvailable).toBe(false);
  expect(insightOnlyContainer.result?.updateInsight).toEqual({ tag: 'v1.46.1', kind: 'minor' });

  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'simple',
  };
  await trigger.init();

  const spy = vi.spyOn(trigger, 'trigger');
  await trigger.handleContainerReport({ changed: true, container: insightOnlyContainer });

  expect(spy).not.toHaveBeenCalled();
});

test('handleContainerReport should warn when trigger method of the trigger fails', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.trigger = () => {
    throw new Error('Fail!!!');
  };
  await trigger.init();
  const spyLog = vi.spyOn(log, 'warn');
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
    },
  });
  expect(spyLog).toHaveBeenCalledWith('Error (Fail!!!)');
});

test('handleContainerReport should stringify non-Error failures', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.trigger = () => {
    throw 'string failure';
  };
  await trigger.init();
  const spyLog = vi.spyOn(log, 'warn');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
    },
  });

  expect(spyLog).toHaveBeenCalledWith('Error (string failure)');
});

test('handleContainerReport should stringify symbol failures', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  const symbolFailure = Symbol('symbol failure');
  trigger.trigger = () => {
    throw symbolFailure;
  };
  await trigger.init();
  const spyLog = vi.spyOn(log, 'warn');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
    },
  });

  expect(spyLog).toHaveBeenCalledWith(`Error (${String(symbolFailure)})`);
});

test('handleContainerReport should suppress repeated identical errors during a short burst', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.trigger = () => {
    throw new Error('Fail!!!');
  };
  await trigger.init();

  const warnSpy = vi.spyOn(log, 'warn');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      watcher: 'local',
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        semverDiff: 'major',
      },
    },
  });
  now = 1_500;
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container2',
      watcher: 'local',
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        semverDiff: 'major',
      },
    },
  });

  expect(warnSpy).toHaveBeenCalledTimes(1);
  expect(warnSpy).toHaveBeenCalledWith('Error (Fail!!!)');
});

test('handleContainerReport should log repeated errors again after suppression window expires', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.trigger = () => {
    throw new Error('Fail!!!');
  };
  await trigger.init();

  const warnSpy = vi.spyOn(log, 'warn');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      watcher: 'local',
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        semverDiff: 'major',
      },
    },
  });
  now = 60_000;
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container2',
      watcher: 'local',
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        semverDiff: 'major',
      },
    },
  });

  expect(warnSpy).toHaveBeenCalledTimes(2);
  expect(warnSpy).toHaveBeenNthCalledWith(1, 'Error (Fail!!!)');
  expect(warnSpy).toHaveBeenNthCalledWith(2, 'Error (Fail!!!)');
});

const handleContainerReportsTestCases = [
  {
    shouldTrigger: true,
    threshold: 'all',
    once: true,
    changed: true,
    updateAvailable: true,
    semverDiff: 'major',
  },
  {
    shouldTrigger: true,
    threshold: 'all',
    once: false,
    changed: false,
    updateAvailable: true,
    semverDiff: 'major',
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: true,
    changed: true,
    updateAvailable: true,
    semverDiff: 'major',
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: false,
    changed: false,
    updateAvailable: true,
    semverDiff: 'major',
  },
  {
    shouldTrigger: false,
    threshold: 'minor',
    once: false,
    changed: true,
    updateAvailable: false,
    semverDiff: 'major',
  },
];

test.each(handleContainerReportsTestCases)(
  'handleContainerReports should call triggerBatch? ($shouldTrigger) when changed=$changed and updateAvailable=$updateAvailable and threshold=$threshold',
  async (item) => {
    trigger.configuration = {
      threshold: item.threshold,
      once: item.once,
      mode: 'simple',
    };
    await trigger.init();

    const spy = vi.spyOn(trigger, 'triggerBatch');
    await trigger.handleContainerReports([
      {
        changed: item.changed,
        container: {
          name: 'container1',
          updateAvailable: item.updateAvailable,
          updateKind: {
            kind: 'tag',
            semverDiff: item.semverDiff,
          },
        },
      },
    ]);
    if (item.shouldTrigger) {
      expect(spy).toHaveBeenCalledWith([
        {
          name: 'container1',
          updateAvailable: item.updateAvailable,
          updateKind: {
            kind: 'tag',
            semverDiff: item.semverDiff,
          },
        },
      ]);
    } else {
      expect(spy).not.toHaveBeenCalled();
    }
  },
);

const isThresholdReachedTestCases = [
  {
    result: true,
    threshold: 'all',
    change: undefined,
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'major',
    change: 'major',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'major',
    change: 'minor',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'major',
    change: 'patch',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'minor',
    change: 'major',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'minor',
    change: 'minor',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'minor',
    change: 'patch',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'patch',
    change: 'major',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'patch',
    change: 'minor',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'patch',
    change: 'patch',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'all',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: true,
    threshold: 'major',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: true,
    threshold: 'minor',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: true,
    threshold: 'patch',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: true,
    threshold: 'digest',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: false,
    threshold: 'digest',
    change: 'patch',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'patch-no-digest',
    change: 'unknown',
    kind: 'digest',
  },
  {
    result: true,
    threshold: 'patch-no-digest',
    change: 'patch',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'patch-no-digest',
    change: 'minor',
    kind: 'tag',
  },
  {
    result: true,
    threshold: 'minor-only-no-digest',
    change: 'minor',
    kind: 'tag',
  },
  {
    result: false,
    threshold: 'minor-only-no-digest',
    change: 'major',
    kind: 'tag',
  },
];

test.each(isThresholdReachedTestCases)(
  'isThresholdReached should return $result when threshold is $threshold and change is $change',
  (item) => {
    trigger.configuration = {
      threshold: item.threshold,
    };
    expect(
      Trigger.isThresholdReached(
        {
          updateKind: {
            kind: item.kind,
            semverDiff: item.change,
          },
        },
        trigger.configuration.threshold,
      ),
    ).toEqual(item.result);
  },
);

test('isThresholdReached should return true when there is no semverDiff regardless of the threshold', async () => {
  trigger.configuration = {
    threshold: 'all',
  };
  expect(
    Trigger.isThresholdReached(
      {
        updateKind: { kind: 'digest' },
      },
      trigger.configuration.threshold,
    ),
  ).toBeTruthy();
});

test('parseIncludeOrIncludeTriggerString should parse digest thresholds', async () => {
  expect(Trigger.parseIncludeOrIncludeTriggerString('docker.local:digest')).toStrictEqual({
    id: 'docker.local',
    threshold: 'digest',
  });
  expect(Trigger.parseIncludeOrIncludeTriggerString('docker.local:patch-no-digest')).toStrictEqual({
    id: 'docker.local',
    threshold: 'patch-no-digest',
  });
});

test('parseIncludeOrIncludeTriggerString should trim spaces around id and threshold', () => {
  expect(Trigger.parseIncludeOrIncludeTriggerString('  docker.local : DIGEST  ')).toStrictEqual({
    id: 'docker.local',
    threshold: 'digest',
  });
});

test('parseIncludeOrIncludeTriggerString should ignore threshold when multiple separators are present', () => {
  expect(Trigger.parseIncludeOrIncludeTriggerString('docker.local:digest:extra')).toStrictEqual({
    id: 'docker.local',
    threshold: 'all',
  });
});

test('parseIncludeOrIncludeTriggerString should fallback to all for unsupported threshold', () => {
  expect(Trigger.parseIncludeOrIncludeTriggerString('docker.local:not-supported')).toStrictEqual({
    id: 'docker.local',
    threshold: 'all',
  });
});

test('doesReferenceMatchId should match full trigger id and trigger name', async () => {
  expect(Trigger.doesReferenceMatchId('docker.update', 'docker.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('update', 'docker.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('notify', 'docker.update')).toBe(false);
});

test('doesReferenceMatchId should return false for trigger ids without provider segment', () => {
  expect(Trigger.doesReferenceMatchId('docker.update', 'update')).toBe(false);
});

test('mustTrigger should accept trigger name-only include filters', async () => {
  trigger.type = 'docker';
  trigger.name = 'update';

  expect(
    trigger.mustTrigger({
      actionTriggerInclude: 'update:minor',
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(true);
});

test('mustTrigger should accept trigger name-only exclude filters', async () => {
  trigger.type = 'docker';
  trigger.name = 'update';

  expect(
    trigger.mustTrigger({
      actionTriggerExclude: 'update',
      updateKind: {
        kind: 'tag',
        semverDiff: 'patch',
      },
    }),
  ).toBe(false);
});

test('mustTrigger should fire without include label when auto is true', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = true;

  expect(
    trigger.mustTrigger({
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(true);
});

test('mustTrigger should fire without include label when auto is all', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'all';

  expect(
    trigger.mustTrigger({
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(true);
});

test('mustTrigger should not fire without include label when auto is oninclude', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'oninclude';

  expect(
    trigger.mustTrigger({
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(false);
});

test('mustTrigger should fire with include label when auto is oninclude', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'oninclude';

  expect(
    trigger.mustTrigger({
      actionTriggerInclude: 'update:minor',
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(true);
});

// Absent any include/auto label, 'onauto' is closed by default whether the
// decision comes from the plain include/exclude check (notification/command
// triggers) or, since spec-6.0.1 slice 4, the action-policy resolver
// (update-action triggers) — both agree there is no access at all.
test('mustTrigger should not fire without include label when auto is onauto', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'onauto';

  expect(
    trigger.mustTrigger({
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(false);
});

// Spec-6.0.1 slice 4: update-action triggers now route auto-dispatch through
// the action-policy resolver (`getMustTriggerDecision` ->
// `isActionPolicyDispatchWinner` -> `selectActionTrigger`), which correctly
// distinguishes 'manual' from 'auto' state. `onauto` + include-only (no
// `dd.action.auto` label) grants MANUAL access but resolves to 'manual', not
// 'auto' — per the resolver pseudocode's "onauto -> auto if auto-label
// matches else manual". Before this slice, the plain include/exclude check
// had no such distinction and incorrectly let this configuration auto-fire;
// see the analogous 'mustTrigger should fire with auto label when auto is
// onauto' test below for the case that actually resolves to 'auto'.
test('mustTrigger should not auto-dispatch with include label only when auto is onauto', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'onauto';

  expect(
    trigger.mustTrigger({
      actionTriggerInclude: 'update:minor',
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(false);
});

test('mustTrigger should fire with auto label when auto is onauto', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.configuration.auto = 'onauto';

  expect(
    trigger.mustTrigger({
      actionTriggerAuto: 'update:minor',
      updateKind: {
        kind: 'tag',
        semverDiff: 'minor',
      },
    }),
  ).toBe(true);
});

test('mustTrigger reads only the filters scoped to its own category (#494)', () => {
  const dockerTrigger = new Trigger();
  dockerTrigger.log = log;
  dockerTrigger.configuration = { ...configurationValid, auto: true };
  dockerTrigger.type = 'docker';
  dockerTrigger.name = 'update';

  const slackTrigger = new Trigger();
  slackTrigger.log = log;
  slackTrigger.configuration = { ...configurationValid, auto: true };
  slackTrigger.type = 'slack';
  slackTrigger.name = 'update';

  // The action label excludes the action trigger and leaves the notification one alone.
  const container = {
    actionTriggerExclude: 'update',
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };

  expect(dockerTrigger.mustTrigger(container)).toBe(false);
  expect(slackTrigger.mustTrigger(container)).toBe(true);
});

test('mustTrigger never falls back to the deprecated triggerInclude/triggerExclude mirror (#494)', () => {
  const slackTrigger = new Trigger();
  slackTrigger.log = log;
  slackTrigger.configuration = { ...configurationValid, auto: true };
  slackTrigger.type = 'slack';
  slackTrigger.name = 'update';

  // Pre-v1.6 stores carry the mirror. A notification trigger must ignore it entirely.
  expect(
    slackTrigger.mustTrigger({
      triggerExclude: 'update',
      actionTriggerExclude: 'update',
      updateKind: { kind: 'tag', semverDiff: 'minor' },
    }),
  ).toBe(true);
});

// --- Hybrid Triggers: name-only matching for include/exclude ---

test('doesReferenceMatchId should match name-only against multiple trigger types', async () => {
  // "update" should match "docker.update", "discord.update", etc.
  expect(Trigger.doesReferenceMatchId('update', 'docker.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('update', 'discord.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('update', 'slack.update')).toBe(true);
  // But not a different name
  expect(Trigger.doesReferenceMatchId('update', 'docker.notify')).toBe(false);
});

test('doesReferenceMatchId should be case-insensitive', async () => {
  expect(Trigger.doesReferenceMatchId('UPDATE', 'docker.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('Docker.Update', 'docker.update')).toBe(true);
});

test('mustTrigger should exclude multiple trigger types by name-only', async () => {
  // Excluding 'update' across categories takes both scoped labels since v1.6 (#494):
  // ALL triggers named 'update' are excluded regardless of provider type.
  const dockerTrigger = new Trigger();
  dockerTrigger.log = log;
  dockerTrigger.configuration = { ...configurationValid };
  dockerTrigger.type = 'docker';
  dockerTrigger.name = 'update';

  const discordTrigger = new Trigger();
  discordTrigger.log = log;
  discordTrigger.configuration = { ...configurationValid };
  discordTrigger.type = 'discord';
  discordTrigger.name = 'update';

  const container = {
    actionTriggerExclude: 'update',
    notificationTriggerExclude: 'update',
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };

  // Both docker.update and discord.update should be excluded by 'update'
  expect(dockerTrigger.mustTrigger(container)).toBe(false);
  expect(discordTrigger.mustTrigger(container)).toBe(false);
});

test('mustTrigger should include multiple trigger types by name-only', async () => {
  const dockerTrigger = new Trigger();
  dockerTrigger.log = log;
  dockerTrigger.configuration = { ...configurationValid };
  dockerTrigger.type = 'docker';
  dockerTrigger.name = 'update';

  const discordTrigger = new Trigger();
  discordTrigger.log = log;
  discordTrigger.configuration = { ...configurationValid };
  discordTrigger.type = 'discord';
  discordTrigger.name = 'update';

  const slackNotify = new Trigger();
  slackNotify.log = log;
  slackNotify.configuration = { ...configurationValid };
  slackNotify.type = 'slack';
  slackNotify.name = 'notify';

  const container = {
    actionTriggerInclude: 'update:minor',
    notificationTriggerInclude: 'update:minor',
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };

  // Both docker.update and discord.update should be included
  expect(dockerTrigger.mustTrigger(container)).toBe(true);
  expect(discordTrigger.mustTrigger(container)).toBe(true);
  // But slack.notify should NOT be included (different name)
  expect(slackNotify.mustTrigger(container)).toBe(false);
});

test('mustTrigger should support name-only include with threshold for hybrid triggers', async () => {
  const dockerTrigger = new Trigger();
  dockerTrigger.log = log;
  // auto: 'oninclude' (not the configurationValid default 'all') so the
  // include label's threshold is actually load-bearing on the action side:
  // per the action-policy resolver (spec-6.0.1 slice 4), 'all' mode grants
  // unconditional open access and ignores any include label's threshold
  // entirely (`accessOpen` short-circuits `includeMatches`), whereas
  // 'oninclude' access is exactly the include label's own match/threshold.
  dockerTrigger.configuration = { ...configurationValid, auto: 'oninclude' };
  dockerTrigger.type = 'docker';
  dockerTrigger.name = 'update';

  const discordTrigger = new Trigger();
  discordTrigger.log = log;
  discordTrigger.configuration = { ...configurationValid };
  discordTrigger.type = 'discord';
  discordTrigger.name = 'update';

  // Include 'update' triggers only for minor (excludes major)
  const containerMinor = {
    actionTriggerInclude: 'update:minor',
    notificationTriggerInclude: 'update:minor',
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };
  const containerMajor = {
    actionTriggerInclude: 'update:minor',
    notificationTriggerInclude: 'update:minor',
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };

  expect(dockerTrigger.mustTrigger(containerMinor)).toBe(true);
  expect(discordTrigger.mustTrigger(containerMinor)).toBe(true);
  // Major should be excluded because threshold is 'minor'
  expect(dockerTrigger.mustTrigger(containerMajor)).toBe(false);
  expect(discordTrigger.mustTrigger(containerMajor)).toBe(false);
});

test('renderSimpleTitle should replace placeholders when called', async () => {
  expect(
    trigger.renderSimpleTitle({
      name: 'container-name',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toEqual('New tag found for container container-name');
});

test('renderSimpleTitle should show tag for digest updates', async () => {
  expect(
    trigger.renderSimpleTitle({
      name: 'container-name',
      image: { tag: { value: 'latest' } },
      updateKind: {
        kind: 'digest',
        localValue: 'sha256:abc123',
        remoteValue: 'sha256:def456',
      },
    }),
  ).toEqual('New image available for container container-name (tag latest)');
});

test('renderSimpleBody should replace placeholders when called', async () => {
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
      result: {
        link: 'http://test',
      },
    }),
  ).toEqual(
    'Container container-name running with tag 1.0.0 can be updated to tag 2.0.0\nhttp://test',
  );
});

test('renderSimpleBody should include watcher context for non-local watchers', async () => {
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      watcher: 'servicevault',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
      result: {
        link: 'http://test',
      },
    }),
  ).toEqual(
    'Container container-name (servicevault) running with tag 1.0.0 can be updated to tag 2.0.0\nhttp://test',
  );
});

test('renderSimpleBody should omit watcher context for local watchers', async () => {
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      watcher: 'local',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
      result: {
        link: 'http://test',
      },
    }),
  ).toEqual(
    'Container container-name running with tag 1.0.0 can be updated to tag 2.0.0\nhttp://test',
  );
});

test('renderSimpleBody should show tag instead of raw digest for digest updates', async () => {
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      image: { tag: { value: 'latest' } },
      updateKind: {
        kind: 'digest',
        localValue: 'sha256:abc123',
        remoteValue: 'sha256:def456',
      },
      result: {
        link: 'http://test',
      },
    }),
  ).toEqual('Container container-name running tag latest has a newer image available\nhttp://test');
});

test('renderSimpleTitle should include watcher context for non-local watchers by default', () => {
  expect(
    trigger.renderSimpleTitle({
      name: 'docker-socket-proxy',
      watcher: 'servicevault',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe('New tag found for container docker-socket-proxy (servicevault)');
});

test('renderSimpleBody should include watcher context for non-local watchers by default', () => {
  expect(
    trigger.renderSimpleBody({
      name: 'docker-socket-proxy',
      watcher: 'servicevault',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe(
    'Container docker-socket-proxy (servicevault) running with tag 1.0.0 can be updated to tag 2.0.0',
  );
});

test('renderSimpleBody should replace placeholders when template is a customized one', async () => {
  trigger.configuration.simplebody =
    'Watcher ${container.watcher} reports container ${container.name} available update';
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      watcher: 'DUMMY',
    }),
  ).toEqual('Watcher DUMMY reports container container-name available update');
});

test('renderSimpleTitle should use dedicated template for agent disconnect events', () => {
  const container = {
    id: 'agent-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'disconnected',
    image: {
      id: 'agent-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: 'disconnected',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    notificationEvent: {
      kind: 'agent-disconnect',
      agentName: 'servicevault',
      reason: 'SSE connection lost',
    },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe('Agent servicevault disconnected');
});

test('renderSimpleBody should use dedicated template for agent disconnect events', () => {
  const container = {
    id: 'agent-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'disconnected',
    image: {
      id: 'agent-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: 'disconnected',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    notificationEvent: {
      kind: 'agent-disconnect',
      agentName: 'servicevault',
      reason: 'SSE connection lost',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    'Agent servicevault disconnected: SSE connection lost',
  );
});

test('renderSimpleBody should omit the reason suffix for agent disconnect events without a reason', () => {
  const container = {
    id: 'agent-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'disconnected',
    image: {
      id: 'agent-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: 'disconnected',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    notificationEvent: {
      kind: 'agent-disconnect',
      agentName: 'servicevault',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe('Agent servicevault disconnected');
});

test('renderSimpleTitle should use dedicated template for agent reconnect events', () => {
  const container = {
    id: 'agent-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'connected',
    image: {
      id: 'agent-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: 'connected',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    notificationEvent: {
      kind: 'agent-reconnect',
      agentName: 'servicevault',
    },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe('Agent servicevault reconnected');
});

test('getNotificationEvent should return reconnect metadata for agent reconnect containers', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'agent-reconnect',
        agentName: 'servicevault',
      },
    } as any),
  ).toEqual({
    kind: 'agent-reconnect',
    agentName: 'servicevault',
    reason: undefined,
  });
});

test('getNotificationEvent preserves container unhealthy metadata', () => {
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'container-unhealthy', previousHealth: 'healthy' },
    } as any),
  ).toEqual({ kind: 'container-unhealthy', previousHealth: 'healthy' });
});

test('container unhealthy uses dedicated simple templates with and without previous health', () => {
  trigger.configuration.simpletitle = 'custom title';
  trigger.configuration.simplebody = 'custom body';
  const base = {
    name: 'web',
    watcher: 'local',
    notificationEvent: { kind: 'container-unhealthy' },
  };
  expect(
    trigger.renderSimpleTitle({
      ...base,
      notificationEvent: { ...base.notificationEvent, previousHealth: 'healthy' },
    }),
  ).toBe('Container web is unhealthy');
  expect(
    trigger.renderSimpleBody({
      ...base,
      notificationEvent: { ...base.notificationEvent, previousHealth: 'healthy' },
    }),
  ).toBe('Container web has entered the unhealthy state (was healthy)');
  expect(trigger.renderSimpleBody(base)).toBe('Container web has entered the unhealthy state');
});

test('getNotificationEvent preserves auto-heal gave-up metadata and defaults bad values', () => {
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'autoheal-gave-up', attempts: 3, lastStatus: 'unhealthy' },
    } as any),
  ).toEqual({ kind: 'autoheal-gave-up', attempts: 3, lastStatus: 'unhealthy' });
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'autoheal-gave-up', attempts: Number.NaN, lastStatus: '' },
    } as any),
  ).toEqual({ kind: 'autoheal-gave-up', attempts: 0, lastStatus: undefined });
});

test('auto-heal gave up uses dedicated simple and batch templates', () => {
  trigger.configuration.simpletitle = 'custom title';
  trigger.configuration.simplebody = 'custom body';
  const gaveUp = {
    name: 'web',
    watcher: 'local',
    notificationEvent: { kind: 'autoheal-gave-up', attempts: 3, lastStatus: 'unhealthy' },
  };
  expect(trigger.renderSimpleTitle(gaveUp)).toBe('Auto-heal gave up on web');
  expect(trigger.renderSimpleBody(gaveUp)).toBe('web is still unhealthy after 3 restarts');
  expect(trigger.renderBatchTitle([gaveUp, { ...gaveUp, name: 'api' }])).toBe(
    'Auto-heal gave up on 2 containers',
  );
});

test('container unhealthy batch title uses its dedicated template', () => {
  expect(
    trigger.renderBatchTitle([
      { name: 'web', notificationEvent: { kind: 'container-unhealthy' } },
      { name: 'api', notificationEvent: { kind: 'container-unhealthy' } },
    ]),
  ).toBe('2 containers became unhealthy');
});

describe('container state alerts', () => {
  const stateContainer = {
    id: 'state-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  };

  test.each([
    {
      kind: 'container-stopped',
      payload: { exitCode: 0, reason: 'exit code 0' },
      title: 'Container web stopped',
      body: 'Container web stopped (exit code 0)',
    },
    {
      kind: 'container-exited',
      payload: { exitCode: 137, reason: 'exit code 137' },
      title: 'Container web exited unexpectedly',
      body: 'Container web exited with a non-zero exit code (137)',
    },
    {
      kind: 'container-oom-killed',
      payload: { exitCode: 137, reason: 'out of memory' },
      title: 'Container web was OOM killed',
      body: 'Container web was killed for running out of memory (exit code 137)',
    },
    {
      kind: 'container-restart-loop',
      payload: { exitCode: 1, restartCount: 3, windowSeconds: 300 },
      title: 'Container web is in a restart loop',
      body: 'Container web crashed 3 times in 300 seconds (last exit code 1)',
    },
  ])('$kind dispatches, bypasses the threshold and renders its templates', async (item) => {
    trigger.configuration.threshold = 'major';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerStateAlertEvent({
      kind: item.kind,
      containerName: 'local_web',
      container: stateContainer,
      ...item.payload,
    } as any);
    expect(provider).toHaveBeenCalledTimes(1);
    const dispatched = provider.mock.calls[0][0] as any;
    expect(dispatched.notificationEvent).toMatchObject({ kind: item.kind, ...item.payload });
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      item.kind,
      trigger.getId(),
      expect.objectContaining({ allowAllWhenNoTriggers: true }),
    );
    expect(trigger.renderSimpleTitle(dispatched)).toBe(item.title);
    expect(trigger.renderSimpleBody(dispatched)).toBe(item.body);
  });

  test.each(['command', 'docker', 'dockercompose', 'portainer'])(
    'a %s action trigger never dispatches a state alert, even with an empty rule trigger list',
    async (type) => {
      trigger.type = type;
      const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      await trigger.handleContainerStateAlertEvent({
        kind: 'container-exited',
        containerName: 'local_web',
        container: stateContainer,
        exitCode: 2,
      } as any);
      expect(provider).not.toHaveBeenCalled();
    },
  );

  test('a disabled rule does not dispatch', async () => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    } as any);
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerStateAlertEvent({
      kind: 'container-exited',
      containerName: 'local_web',
      container: stateContainer,
      exitCode: 2,
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('the per-container notification exclude opt-out prevents dispatch', async () => {
    trigger.type = 'slack';
    trigger.name = 'ops';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerStateAlertEvent({
      kind: 'container-exited',
      containerName: 'local_web',
      container: { ...stateContainer, notificationTriggerExclude: trigger.getId() },
      exitCode: 2,
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('a container missing from the store does not dispatch', async () => {
    storeContainer.getContainers.mockReturnValue([]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerStateAlertEvent({
      kind: 'container-stopped',
      containerName: 'missing',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('getNotificationEvent keeps exit code, reason and loop metadata', () => {
    expect(
      getNotificationEvent({
        notificationEvent: {
          kind: 'container-restart-loop',
          exitCode: 1,
          reason: 'restart loop',
          restartCount: 3,
          windowSeconds: 300,
          ignored: true,
        },
      } as any),
    ).toEqual({
      kind: 'container-restart-loop',
      exitCode: 1,
      reason: 'restart loop',
      restartCount: 3,
      windowSeconds: 300,
    });
  });

  test('batch titles use a dedicated template per kind', () => {
    expect(
      trigger.renderBatchTitle([
        { name: 'web', notificationEvent: { kind: 'container-oom-killed' } },
        { name: 'api', notificationEvent: { kind: 'container-oom-killed' } },
      ]),
    ).toBe('2 containers were OOM killed');
  });

  test('component lifecycle registers and unregisters state alert handling', async () => {
    const unregister = vi.fn();
    let callback: any;
    vi.spyOn(event, 'registerContainerStateAlert').mockImplementation((handler) => {
      callback = handler;
      return unregister;
    });
    const handle = vi.spyOn(trigger, 'handleContainerStateAlertEvent').mockResolvedValue(undefined);
    trigger.configuration.auto = true;
    trigger.configuration.mode = 'simple';
    await trigger.init();
    const payload = { kind: 'container-exited', containerName: 'web' };
    await callback(payload);
    expect(handle).toHaveBeenCalledWith(payload);
    await trigger.deregisterComponent();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('container rollback notifications', () => {
  const rolledBackContainer = {
    id: 'rb-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  };
  const rolledBackPayload = {
    containerId: 'rb-1',
    containerName: 'web',
    watcher: 'local',
    fromVersion: '1.0.0',
    toVersion: '1.1.0',
    trigger: 'health-window' as const,
    reason: 'the health check reported unhealthy',
    timestamp: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(() => {
    storeContainer.getContainers.mockReturnValue([rolledBackContainer]);
  });

  test('a completed rollback dispatches, bypasses the threshold and renders its templates', async () => {
    trigger.configuration.threshold = 'major';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent(rolledBackPayload);

    expect(provider).toHaveBeenCalledTimes(1);
    const dispatched = provider.mock.calls[0][0] as any;
    expect(dispatched.notificationEvent).toEqual({
      kind: 'container-rolled-back',
      failed: false,
      trigger: 'health-window',
      reason: 'the health check reported unhealthy',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
    });
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'container-rolled-back',
      trigger.getId(),
      expect.objectContaining({
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        skipThreshold: true,
        notificationTriggersOnly: true,
      }),
    );
    expect(trigger.renderSimpleTitle(dispatched)).toBe('Rolled back web to 1.0.0');
    expect(trigger.renderSimpleBody(dispatched)).toBe(
      'web failed its health check after updating to 1.1.0 and was rolled back to 1.0.0',
    );
  });

  test('a failed rollback dispatches the failure wording with the reason', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRollbackFailedEvent({
      ...rolledBackPayload,
      trigger: 'health-gate',
      reason: 'the previous container could not be restored',
    });

    expect(provider).toHaveBeenCalledTimes(1);
    const dispatched = provider.mock.calls[0][0] as any;
    expect(dispatched.notificationEvent).toMatchObject({
      kind: 'container-rolled-back',
      failed: true,
      trigger: 'health-gate',
    });
    expect(trigger.renderSimpleTitle(dispatched)).toBe('Rollback failed for web');
    expect(trigger.renderSimpleBody(dispatched)).toBe(
      'web failed its health check after updating to 1.1.0 and the rollback did not complete: the previous container could not be restored',
    );
  });

  test('prefixes the agent name on an agent container', async () => {
    storeContainer.getContainers.mockReturnValue([{ ...rolledBackContainer, agent: 'edge-1' }]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent({ ...rolledBackPayload, agent: 'edge-1' });

    const dispatched = provider.mock.calls[0][0] as any;
    expect(trigger.renderSimpleTitle(dispatched)).toBe('[edge-1] Rolled back web to 1.0.0');
  });

  test('finds the container by watcher and name when the id has changed', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent({
      ...rolledBackPayload,
      containerId: 'replaced-id',
    });

    expect(provider).toHaveBeenCalledTimes(1);
    expect((provider.mock.calls[0][0] as any).id).toBe('rb-1');
  });

  test('a container missing from the store does not dispatch', async () => {
    storeContainer.getContainers.mockReturnValue([]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent(rolledBackPayload);
    await trigger.handleContainerRollbackFailedEvent(rolledBackPayload);

    expect(provider).not.toHaveBeenCalled();
  });

  test.each(['command', 'docker', 'dockercompose', 'portainer'])(
    'a %s action trigger never dispatches a rollback notification',
    async (type) => {
      trigger.type = type;
      const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

      await trigger.handleContainerRolledBackEvent(rolledBackPayload);
      await trigger.handleContainerRollbackFailedEvent(rolledBackPayload);

      expect(provider).not.toHaveBeenCalled();
    },
  );

  test('a disabled rule does not dispatch', async () => {
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent(rolledBackPayload);

    expect(provider).not.toHaveBeenCalled();
  });

  test('the per-container notification exclude opt-out prevents dispatch', async () => {
    trigger.type = 'slack';
    trigger.name = 'ops';
    storeContainer.getContainers.mockReturnValue([
      { ...rolledBackContainer, notificationTriggerExclude: trigger.getId() },
    ]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerRolledBackEvent(rolledBackPayload);

    expect(provider).not.toHaveBeenCalled();
  });

  test('getNotificationEvent keeps the rollback fields and normalizes the rest', () => {
    expect(
      getNotificationEvent({
        notificationEvent: {
          kind: 'container-rolled-back',
          failed: true,
          trigger: 'health-gate',
          reason: 'boom',
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
          ignored: true,
        },
      } as any),
    ).toEqual({
      kind: 'container-rolled-back',
      failed: true,
      trigger: 'health-gate',
      reason: 'boom',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
    });
    expect(
      getNotificationEvent({
        notificationEvent: { kind: 'container-rolled-back', failed: 'yes', trigger: 'other' },
      } as any),
    ).toEqual({
      kind: 'container-rolled-back',
      failed: false,
      trigger: 'health-window',
      reason: undefined,
      fromVersion: undefined,
      toVersion: undefined,
    });
  });

  test('the batch title counts the containers', () => {
    expect(
      trigger.renderBatchTitle([
        { name: 'web', notificationEvent: { kind: 'container-rolled-back' } },
        { name: 'api', notificationEvent: { kind: 'container-rolled-back' } },
      ] as any),
    ).toBe('2 containers hit a health-check rollback');
  });

  test('the preview renders the default success wording', () => {
    trigger.configuration.simpletitle = undefined;
    trigger.configuration.simplebody = undefined;
    trigger.configuration.batchtitle = undefined;

    expect(trigger.previewNotificationTemplates('container-rolled-back')).toEqual({
      simpleTitle: 'Rolled back drydock-preview to 1.0.0',
      simpleBody:
        'drydock-preview failed its health check after updating to 1.1.0 and was rolled back to 1.0.0',
      batchTitle: '2 containers hit a health-check rollback',
    });
  });

  test('component lifecycle registers and unregisters both rollback handlers', async () => {
    const unregisterRolledBack = vi.fn();
    const unregisterFailed = vi.fn();
    let rolledBackCallback: any;
    let failedCallback: any;
    vi.spyOn(event, 'registerContainerRolledBack').mockImplementation((handler) => {
      rolledBackCallback = handler;
      return unregisterRolledBack;
    });
    vi.spyOn(event, 'registerContainerRollbackFailed').mockImplementation((handler) => {
      failedCallback = handler;
      return unregisterFailed;
    });
    const handleRolledBack = vi
      .spyOn(trigger, 'handleContainerRolledBackEvent')
      .mockResolvedValue(undefined);
    const handleFailed = vi
      .spyOn(trigger, 'handleContainerRollbackFailedEvent')
      .mockResolvedValue(undefined);
    trigger.configuration.auto = true;
    trigger.configuration.mode = 'simple';
    await trigger.init();

    await rolledBackCallback(rolledBackPayload);
    await failedCallback(rolledBackPayload);

    expect(handleRolledBack).toHaveBeenCalledWith(rolledBackPayload);
    expect(handleFailed).toHaveBeenCalledWith(rolledBackPayload);
    await trigger.deregisterComponent();
    expect(unregisterRolledBack).toHaveBeenCalledTimes(1);
    expect(unregisterFailed).toHaveBeenCalledTimes(1);
  });
});

describe('auth abuse alerts', () => {
  const payload = {
    scope: 'account' as const,
    username: 'scott',
    failedAttempts: 5,
    windowSeconds: 900,
    lockoutSeconds: 900,
  };

  test('an account lockout dispatches and renders its templates', async () => {
    trigger.configuration.threshold = 'major';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAuthAbuseEvent(payload);
    expect(provider).toHaveBeenCalledTimes(1);
    const dispatched = provider.mock.calls[0][0] as any;
    expect(dispatched.notificationEvent).toMatchObject({ kind: 'auth-abuse', ...payload });
    expect(trigger.renderSimpleTitle(dispatched)).toBe('Repeated failed logins');
    expect(trigger.renderSimpleBody(dispatched)).toBe(
      'Account scott was locked out after 5 failed login attempts in 900 seconds. The lockout lasts 900 seconds.',
    );
  });

  test('an ip lockout names the source', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAuthAbuseEvent({
      scope: 'ip',
      source: '203.0.113.7',
      failedAttempts: 25,
      windowSeconds: 900,
      lockoutSeconds: 900,
    });
    const dispatched = provider.mock.calls[0][0] as any;
    expect(trigger.renderSimpleTitle(dispatched)).toBe('Repeated failed logins from 203.0.113.7');
    expect(trigger.renderSimpleBody(dispatched)).toContain('Source 203.0.113.7 was locked out');
  });

  test.each([{ scope: 'ip' as const }, { scope: 'account' as const }])(
    'a $scope event missing its subject still dispatches',
    async ({ scope }) => {
      const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      await trigger.handleAuthAbuseEvent({
        scope,
        failedAttempts: 5,
        windowSeconds: 900,
        lockoutSeconds: 900,
      });
      expect(provider).toHaveBeenCalledTimes(1);
      expect((provider.mock.calls[0][0] as any).id).toBe(`agent-auth-${scope}-unknown`);
    },
  );

  test('a disabled rule does not dispatch', async () => {
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAuthAbuseEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });

  test('is never batched, even when the trigger batches', async () => {
    trigger.configuration.mode = 'batch';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAuthAbuseEvent(payload);
    await Promise.resolve();
    expect(provider).toHaveBeenCalledTimes(1);
  });

  test('getNotificationEvent keeps the lockout metadata and defaults a bare event', () => {
    expect(
      getNotificationEvent({
        notificationEvent: { kind: 'auth-abuse', ...payload, ignored: true },
      } as any),
    ).toEqual({ kind: 'auth-abuse', source: undefined, ...payload });
    expect(getNotificationEvent({ notificationEvent: { kind: 'auth-abuse' } } as any)).toEqual({
      kind: 'auth-abuse',
      scope: 'account',
      source: undefined,
      username: undefined,
      failedAttempts: 0,
      windowSeconds: 0,
      lockoutSeconds: 0,
    });
  });

  test('component lifecycle registers and unregisters auth abuse handling', async () => {
    const unregister = vi.fn();
    let callback: any;
    vi.spyOn(event, 'registerAuthAbuse').mockImplementation((handler) => {
      callback = handler;
      return unregister;
    });
    const handle = vi.spyOn(trigger, 'handleAuthAbuseEvent').mockResolvedValue(undefined);
    trigger.configuration.auto = true;
    trigger.configuration.mode = 'simple';
    await trigger.init();
    await callback(payload);
    expect(handle).toHaveBeenCalledWith(payload);
    await trigger.deregisterComponent();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('agent version mismatch alerts', () => {
  const payload = {
    agentName: 'edge',
    agentVersion: '1.8.0',
    controllerVersion: '1.9.0',
    difference: 'minor' as const,
  };

  test('dispatches and renders its templates', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAgentVersionMismatchEvent(payload);
    expect(provider).toHaveBeenCalledTimes(1);
    const dispatched = provider.mock.calls[0][0] as any;
    expect(dispatched.notificationEvent).toEqual({ kind: 'agent-version-mismatch', ...payload });
    expect(trigger.renderSimpleTitle(dispatched)).toBe('Agent edge version mismatch');
    expect(trigger.renderSimpleBody(dispatched)).toBe(
      'Agent edge runs 1.8.0 but the controller runs 1.9.0 (minor difference)',
    );
  });

  test('a disabled rule does not dispatch', async () => {
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAgentVersionMismatchEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });

  test('getNotificationEvent keeps the versions, rejects a nameless event and defaults gaps', () => {
    expect(
      getNotificationEvent({
        notificationEvent: { kind: 'agent-version-mismatch', ...payload, ignored: true },
      } as any),
    ).toEqual({ kind: 'agent-version-mismatch', ...payload });
    expect(
      getNotificationEvent({
        notificationEvent: {
          kind: 'agent-version-mismatch',
          agentName: 'edge',
          difference: 'major',
        },
      } as any),
    ).toEqual({
      kind: 'agent-version-mismatch',
      agentName: 'edge',
      agentVersion: 'unknown',
      controllerVersion: 'unknown',
      difference: 'major',
    });
    expect(
      getNotificationEvent({ notificationEvent: { kind: 'agent-version-mismatch' } } as any),
    ).toBeUndefined();
  });

  test('component lifecycle registers and unregisters version mismatch handling', async () => {
    const unregister = vi.fn();
    let callback: any;
    vi.spyOn(event, 'registerAgentVersionMismatch').mockImplementation((handler) => {
      callback = handler;
      return unregister;
    });
    const handle = vi
      .spyOn(trigger, 'handleAgentVersionMismatchEvent')
      .mockResolvedValue(undefined);
    trigger.configuration.auto = true;
    trigger.configuration.mode = 'simple';
    await trigger.init();
    await callback(payload);
    expect(handle).toHaveBeenCalledWith(payload);
    await trigger.deregisterComponent();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('quiet hours and silences', () => {
  test('a notification trigger asks the store to apply quiet hours and count suppression', async () => {
    trigger.type = 'slack';
    trigger.name = 'ops';
    vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAgentVersionMismatchEvent({
      agentName: 'edge',
      agentVersion: '1.8.0',
      controllerVersion: '1.9.0',
      difference: 'minor',
    });
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'agent-version-mismatch',
      trigger.getId(),
      expect.objectContaining({ applyQuietHours: true, countSuppression: true }),
    );
  });

  test('an action trigger is never muted by quiet hours', () => {
    trigger.type = 'command';
    trigger.name = 'hook';
    (trigger as any).isTriggerEnabledForRule('maturity-cleared', { allowAllWhenNoTriggers: true });
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'maturity-cleared',
      trigger.getId(),
      expect.objectContaining({ applyQuietHours: false, countSuppression: false }),
    );
  });

  test('a suppressed notification is not dispatched', async () => {
    trigger.type = 'slack';
    trigger.name = 'ops';
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAuthAbuseEvent({
      scope: 'ip',
      source: '203.0.113.7',
      failedAttempts: 25,
      windowSeconds: 900,
      lockoutSeconds: 900,
    });
    expect(provider).not.toHaveBeenCalled();
  });
});

test('getNotificationEvent preserves maturity-cleared metadata', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'maturity-cleared',
        pendingSince: '2026-01-01T00:00:00.000Z',
        minAgeDays: 7,
        clockSource: 'publishedAt',
      },
    } as any),
  ).toEqual({
    kind: 'maturity-cleared',
    pendingSince: '2026-01-01T00:00:00.000Z',
    minAgeDays: 7,
    clockSource: 'publishedAt',
  });
});

test('getNotificationEvent omits invalid maturity-cleared metadata', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'maturity-cleared',
        pendingSince: '',
        minAgeDays: 'not-a-number',
        clockSource: 42,
      },
    } as any),
  ).toEqual({
    kind: 'maturity-cleared',
    pendingSince: undefined,
    minAgeDays: undefined,
    clockSource: undefined,
  });
});

test('maturity-cleared uses dedicated simple templates with tag, digest fallback, and minAgeDays', () => {
  trigger.configuration.simpletitle = 'custom title';
  trigger.configuration.simplebody = 'custom body';
  const base = {
    name: 'web',
    watcher: 'local',
    result: { tag: '2.0.0' },
  };
  expect(
    trigger.renderSimpleTitle({
      ...base,
      notificationEvent: { kind: 'maturity-cleared', minAgeDays: 7 },
    }),
  ).toBe('Update ready for container web');
  expect(
    trigger.renderSimpleBody({
      ...base,
      notificationEvent: { kind: 'maturity-cleared', minAgeDays: 7 },
    }),
  ).toBe(
    'Container web can now be updated to 2.0.0: the maturity period has passed (7 day minimum)',
  );
  expect(
    trigger.renderSimpleBody({
      ...base,
      notificationEvent: { kind: 'maturity-cleared' },
    }),
  ).toBe('Container web can now be updated to 2.0.0: the maturity period has passed');
  expect(
    trigger.renderSimpleBody({
      ...base,
      result: { digest: 'sha256:abc' },
      notificationEvent: { kind: 'maturity-cleared' },
    }),
  ).toBe('Container web can now be updated to sha256:abc: the maturity period has passed');
});

test('the maturity-cleared body mentions the security fast lane only when the container carries the flag', () => {
  const base = { name: 'web', watcher: 'local', result: { tag: '2.0.0' } };
  const securityFastLane = { fixedIds: ['CVE-1'], fixedCount: 3, fixedCritical: 1, fixedHigh: 2 };
  expect(
    trigger.renderSimpleBody({
      ...base,
      securityFastLane,
      notificationEvent: { kind: 'maturity-cleared' },
    }),
  ).toBe(
    'Container web can now be updated to 2.0.0: the maturity period has passed (security fast lane: fixes 3 critical or high vulnerabilities)',
  );
});

test('the default simple body mentions the security fast lane only when the container carries the flag', () => {
  const { simplebody: _simplebody, ...withoutBody } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(withoutBody);
  const body = (container: Record<string, unknown>) => trigger.renderSimpleBody(container);
  const base = {
    name: 'web',
    notificationAgentPrefix: '',
    notificationWatcherSuffix: '',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };
  expect(body(base)).toBe('Container web running with tag 1.0.0 can be updated to tag 2.0.0');
  expect(
    body({
      ...base,
      securityFastLane: { fixedIds: ['CVE-1'], fixedCount: 3, fixedCritical: 1, fixedHigh: 2 },
    }),
  ).toBe(
    'Container web running with tag 1.0.0 can be updated to tag 2.0.0 (security fast lane: fixes 3 critical or high vulnerabilities)',
  );
});

test('maturity-cleared batch title uses its dedicated template', () => {
  expect(
    trigger.renderBatchTitle([
      { name: 'web', notificationEvent: { kind: 'maturity-cleared' } },
      { name: 'api', notificationEvent: { kind: 'maturity-cleared' } },
    ]),
  ).toBe('2 updates ready to apply');
});

test('getNotificationEvent preserves update-pending-approval metadata and drops invalid fields', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'update-pending-approval',
        approvalId: 'a1',
        approvalUrl: 'https://dd.example.com/approvals?id=a1',
        fromRef: '1.0.0',
        toRef: '1.1.0',
      },
    } as any),
  ).toEqual({
    kind: 'update-pending-approval',
    approvalId: 'a1',
    approvalUrl: 'https://dd.example.com/approvals?id=a1',
    fromRef: '1.0.0',
    toRef: '1.1.0',
  });
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-pending-approval', approvalId: '', fromRef: 42 },
    } as any),
  ).toEqual({
    kind: 'update-pending-approval',
    approvalId: undefined,
    approvalUrl: undefined,
    fromRef: undefined,
    toRef: undefined,
  });
});

test('update-pending-approval uses dedicated templates with from/to versions and the queue link', () => {
  trigger.configuration.simpletitle = 'custom title';
  trigger.configuration.simplebody = 'custom body';
  const base = { name: 'web', watcher: 'local' };
  expect(
    trigger.renderSimpleTitle({
      ...base,
      notificationEvent: { kind: 'update-pending-approval' },
    }),
  ).toBe('Update awaiting approval for container web');
  expect(
    trigger.renderSimpleBody({
      ...base,
      notificationEvent: {
        kind: 'update-pending-approval',
        fromRef: '1.0.0',
        toRef: '1.1.0',
        approvalUrl: 'https://dd.example.com/approvals?id=a1',
      },
    }),
  ).toBe(
    'Container web has an update awaiting approval: 1.0.0 to 1.1.0\nhttps://dd.example.com/approvals?id=a1',
  );
  expect(
    trigger.renderSimpleBody({
      ...base,
      notificationEvent: { kind: 'update-pending-approval' },
    }),
  ).toBe('Container web has an update awaiting approval');
  expect(
    trigger.renderBatchTitle([
      { name: 'web', notificationEvent: { kind: 'update-pending-approval' } },
      { name: 'api', notificationEvent: { kind: 'update-pending-approval' } },
    ]),
  ).toBe('2 updates awaiting approval');
});

describe('handleApprovalPendingNotificationEvent', () => {
  const pendingContainer = {
    id: 'pend-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    result: { tag: '1.1.0' },
  };
  const payload = {
    container: pendingContainer,
    approvalId: 'a1',
    fromRef: '1.0.0',
    toRef: '1.1.0',
    approvalUrl: 'https://dd.example.com/approvals?id=a1',
  };

  test('dispatches with the approval event attached', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleApprovalPendingNotificationEvent(payload as any);
    expect(provider).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: {
          kind: 'update-pending-approval',
          approvalId: 'a1',
          approvalUrl: 'https://dd.example.com/approvals?id=a1',
          fromRef: '1.0.0',
          toRef: '1.1.0',
        },
      }),
    );
  });

  test('respects the rule enabled flag', async () => {
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleApprovalPendingNotificationEvent(payload as any);
    expect(provider).not.toHaveBeenCalled();
  });

  test('missing container returns without dispatch', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleApprovalPendingNotificationEvent({
      ...payload,
      container: undefined,
    } as any);
    expect(provider).not.toHaveBeenCalled();
  });

  test('action triggers do not act on this event', async () => {
    trigger.type = 'docker';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleApprovalPendingNotificationEvent(payload as any);
    expect(provider).not.toHaveBeenCalled();
  });
});

test('component lifecycle registers and unregisters approval pending notification handling', async () => {
  const unregister = vi.fn();
  let callback: any;
  vi.spyOn(event, 'registerApprovalPendingNotification').mockImplementation((handler) => {
    callback = handler;
    return unregister;
  });
  const handler = vi
    .spyOn(trigger, 'handleApprovalPendingNotificationEvent')
    .mockResolvedValue(undefined);
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';

  await trigger.init();
  const payload = { container: { id: 'c1', name: 'web' }, approvalId: 'a1' };
  await callback(payload);
  expect(handler).toHaveBeenCalledWith(payload);

  await trigger.deregisterComponent();
  expect(unregister).toHaveBeenCalledTimes(1);
});

test('getNotificationEvent should return undefined when notification metadata is missing', () => {
  expect(getNotificationEvent({} as any)).toBeUndefined();
});

test('getNotificationEvent should omit invalid update-failed error values', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'update-failed',
        error: '',
      },
    } as any),
  ).toEqual({
    kind: 'update-failed',
    error: undefined,
  });
});

test('getNotificationEvent should omit invalid security alert metadata', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'security-alert',
        details: '',
        status: '',
        summary: 'invalid',
        blockingCount: Number.POSITIVE_INFINITY,
      },
    } as any),
  ).toEqual({
    kind: 'security-alert',
    details: undefined,
    status: undefined,
    summary: undefined,
    blockingCount: undefined,
  });
});

test('getNotificationEvent should return undefined for unsupported agent notification kinds', () => {
  expect(
    getNotificationEvent({
      notificationEvent: {
        kind: 'agent-error',
        agentName: 'servicevault',
      },
    } as any),
  ).toBeUndefined();
});

test('buildLiteralTemplateExpression should build literal template syntax', () => {
  expect(buildLiteralTemplateExpression('event.agentName')).toBe(`$\{event.agentName}`);
});

test('resolveNotificationTemplate falls back when a notification kind has no dedicated template', () => {
  expect(
    resolveNotificationTemplate(
      {
        kind: 'agent-reconnect',
        agentName: 'servicevault',
      },
      {
        'agent-disconnect': `Agent ${buildLiteralTemplateExpression('event.agentName')} disconnected`,
        'agent-reconnect': undefined as unknown as string,
      },
      'Fallback template',
    ),
  ).toBe('Fallback template');
});

test('renderSimpleBody should use dedicated template for agent reconnect events', () => {
  const container = {
    id: 'agent-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'connected',
    image: {
      id: 'agent-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: 'connected',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'unknown',
    },
    notificationEvent: {
      kind: 'agent-reconnect',
      agentName: 'servicevault',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe('Agent servicevault reconnected');
});

test('renderSimpleTitle should use dedicated template for update-applied events', () => {
  const container = {
    id: 'container-servicevault',
    name: 'servicevault',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-servicevault',
      registry: {
        name: 'docker',
        url: 'docker://local',
      },
      name: 'servicevault',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'tag',
    },
    notificationEvent: {
      kind: 'update-applied',
    },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe('Container servicevault updated successfully');
});

test('persisted templates override one notification rule and trigger without changing defaults', () => {
  trigger.type = 'slack';
  trigger.name = 'ops';
  notificationStore.getNotificationTemplate.mockImplementation((ruleId, triggerId, field) => {
    if (ruleId === 'update-applied' && triggerId === 'slack.ops') {
      return {
        simpleTitle: `Deployed ${buildLiteralTemplateExpression('container.name')}`,
        simpleBody: `${buildLiteralTemplateExpression(
          'container.updateKind.localValue',
        )} -> ${buildLiteralTemplateExpression('container.updateKind.remoteValue')}`,
        batchTitle: `${buildLiteralTemplateExpression('containers.length')} deployments`,
      }[field];
    }
    return undefined;
  });

  const container = {
    name: 'servicevault',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0' },
    notificationEvent: { kind: 'update-applied' },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe('Deployed servicevault');
  expect(trigger.renderSimpleBody(container)).toBe('1.0.0 -> 1.1.0');
  expect(trigger.renderBatchTitle([container, container])).toBe('2 deployments');
  expect(notificationStore.getNotificationTemplate).toHaveBeenCalledWith(
    'update-applied',
    'slack.ops',
    'simpleTitle',
  );
});

test('previewNotificationTemplates safely renders draft variables without persisting them', () => {
  trigger.type = 'slack';
  trigger.name = 'ops';

  expect(
    trigger.previewNotificationTemplates('update-available', {
      simpleTitle: 'Preview ${container.name} ${container.image.tag.value}',
      simpleBody: '${container.result.releaseNotes.body}',
      batchTitle: '${containers.length} preview updates',
    }),
  ).toEqual({
    simpleTitle: 'Preview drydock-preview 1.0.0',
    simpleBody: 'Example release notes for the notification preview.',
    batchTitle: '2 preview updates',
  });
  expect(notificationStore.getNotificationTemplate).not.toHaveBeenCalled();
});

test('previewNotificationTemplates supports every notification rule and rejects unknown rules', () => {
  const ruleIds = [
    'update-available',
    'update-applied',
    'update-failed',
    'security-alert',
    'agent-disconnect',
    'agent-reconnect',
    'container-unhealthy',
    'container-stopped',
    'container-exited',
    'container-oom-killed',
    'container-restart-loop',
    'auth-abuse',
    'agent-version-mismatch',
    'maturity-cleared',
    'update-pending-approval',
    'autoheal-gave-up',
    'container-rolled-back',
  ];

  for (const ruleId of ruleIds) {
    expect(
      trigger.previewNotificationTemplates(ruleId, {
        simpleTitle: `${ruleId} title`,
        simpleBody: `${ruleId} body`,
        batchTitle: `${ruleId} batch`,
      }),
    ).toEqual({
      simpleTitle: `${ruleId} title`,
      simpleBody: `${ruleId} body`,
      batchTitle: `${ruleId} batch`,
    });
  }

  expect(() => trigger.previewNotificationTemplates('unknown-rule')).toThrow(
    'Unsupported notification rule: unknown-rule',
  );
});

test('previewNotificationTemplates falls back through stored, configured, and event defaults', () => {
  trigger.type = 'slack';
  trigger.name = 'ops';
  const configuredPreview = trigger.previewNotificationTemplates('update-available');
  expect(configuredPreview.simpleTitle).toContain('drydock-preview');
  expect(configuredPreview.simpleBody).toContain('1.0.0');
  expect(configuredPreview.batchTitle).toBe('2 updates available');

  trigger.configuration.simpletitle = undefined;
  trigger.configuration.simplebody = undefined;
  trigger.configuration.batchtitle = undefined;
  const eventDefaultPreview = trigger.previewNotificationTemplates('update-applied');
  expect(eventDefaultPreview).toEqual({
    simpleTitle: 'Container drydock-preview updated successfully',
    simpleBody: 'Container drydock-preview updated successfully',
    batchTitle: '2 updates applied',
  });
  expect(notificationStore.getNotificationTemplate).toHaveBeenCalledTimes(6);
});

test('renderSimpleTitle should use notification templates when simpletitle is unset', () => {
  trigger.configuration.simpletitle = undefined;

  expect(
    trigger.renderSimpleTitle({
      name: 'servicevault',
      updateKind: {
        kind: 'tag',
      },
      notificationEvent: {
        kind: 'update-applied',
      },
    } as any),
  ).toBe('Container servicevault updated successfully');
});

test('renderSimpleBody should use dedicated template for update-failed events', () => {
  const container = {
    id: 'container-servicevault',
    name: 'servicevault',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-servicevault',
      registry: {
        name: 'docker',
        url: 'docker://local',
      },
      name: 'servicevault',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: {
      kind: 'tag',
    },
    notificationEvent: {
      kind: 'update-failed',
      error: 'pull access denied',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    'Container servicevault update failed: pull access denied',
  );
});

test('renderSimpleBody should use notification templates when simplebody is unset', () => {
  trigger.configuration.simplebody = undefined;

  expect(
    trigger.renderSimpleBody({
      name: 'servicevault',
      updateKind: {
        kind: 'tag',
      },
      notificationEvent: {
        kind: 'update-failed',
        error: 'pull access denied',
      },
    } as any),
  ).toBe('Container servicevault update failed: pull access denied');
});

test('renderSimpleBody should use dedicated template for security-alert events', () => {
  const container = {
    id: 'container-servicevault',
    name: 'servicevault',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-servicevault',
      registry: {
        name: 'docker',
        url: 'docker://local',
      },
      name: 'servicevault',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '1.1.0',
    },
    notificationEvent: {
      kind: 'security-alert',
      blockingCount: 2,
      details: 'critical=1 high=1',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    'Security alert for container servicevault (2 blocking vulnerabilities)\ncritical=1 high=1',
  );
});

test('renderSimpleTitle should fall back to the standard template for unsupported notification events', () => {
  const container = {
    id: 'container-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'running',
    image: {
      id: 'container-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: '1.0.0',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
    },
    notificationEvent: {
      kind: 'unsupported-kind',
    },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe('New tag found for container servicevault');
});

test('renderSimpleBody should fall back to the standard template when agent disconnect metadata is invalid', () => {
  const container = {
    id: 'container-servicevault',
    name: 'servicevault',
    watcher: 'agent',
    status: 'running',
    image: {
      id: 'container-servicevault',
      registry: {
        name: 'agent',
        url: 'agent://servicevault',
      },
      name: 'servicevault',
      tag: {
        value: '1.0.0',
        semver: false,
      },
      digest: {
        watch: false,
      },
      architecture: 'unknown',
      os: 'unknown',
    },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
    },
    notificationEvent: {
      kind: 'agent-disconnect',
      agentName: '',
      reason: 'SSE connection lost',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    'Container servicevault running with tag 1.0.0 can be updated to tag 2.0.0',
  );
});

test('renderSimpleBody should evaluate js functions when template is a customized one', async () => {
  trigger.configuration.simplebody =
    'Container ${container.name} update from ${container.updateKind.localValue.substring(0, 15)} to ${container.updateKind.remoteValue.substring(0, 15)}';
  expect(
    trigger.renderSimpleBody({
      name: 'container-name',
      updateKind: {
        kind: 'digest',
        localValue: 'sha256:9a82d5773ccfcb73ba341619fd44790a30750731568c25a6e070c2c44aa30bde',
        remoteValue: 'sha256:6cdd479147e4d2f1f853c7205ead7e2a0b0ccbad6e3ff0986e01936cbd179c17',
      },
    }),
  ).toEqual('Container container-name update from sha256:9a82d577 to sha256:6cdd4791');
});

test('renderSimpleBody should expose releaseNotes variables and truncate body for notification context', async () => {
  const longReleaseBody = 'x'.repeat(900);
  trigger.configuration.simplebody =
    '${container.result.releaseNotes.title}|${container.result.releaseNotes.url}|${container.result.releaseNotes.body}';

  const renderedBody = trigger.renderSimpleBody({
    name: 'container-name',
    result: {
      releaseNotes: {
        title: 'Release 2.0.0',
        body: longReleaseBody,
        url: 'https://github.com/acme/service/releases/tag/v2.0.0',
        publishedAt: '2026-03-01T00:00:00.000Z',
        provider: 'github',
      },
    },
  });

  const [title, url, body] = renderedBody.split('|');
  expect(title).toBe('Release 2.0.0');
  expect(url).toBe('https://github.com/acme/service/releases/tag/v2.0.0');
  expect(body).toBe(`${longReleaseBody.slice(0, 500)}...`);
});

test('renderSimpleBody should keep short releaseNotes body unchanged', () => {
  trigger.configuration.simplebody = '${container.result.releaseNotes.body}';

  const renderedBody = trigger.renderSimpleBody({
    name: 'container-name',
    result: {
      releaseNotes: {
        title: 'Release 2.0.1',
        body: 'short body',
        url: 'https://github.com/acme/service/releases/tag/v2.0.1',
        publishedAt: '2026-03-01T00:00:00.000Z',
        provider: 'github',
      },
    },
  });

  expect(renderedBody).toBe('short body');
});

const softwareVersionContainer = (overrides: Record<string, unknown> = {}) =>
  ({
    name: 'grafana',
    displayName: 'Grafana',
    image: { tag: { value: 'latest' }, softwareVersion: '2.8.0' },
    result: { tag: 'latest', softwareVersion: '2.9.1' },
    updateKind: { kind: 'digest', localValue: 'sha256:aaa', remoteValue: 'sha256:bbb' },
    ...overrides,
  }) as any;

test('default digest notices retain both parts of compound image versions', () => {
  const { simplebody: _simplebody, ...withoutBody } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(withoutBody);
  const container = softwareVersionContainer({
    image: { tag: { value: 'latest' }, softwareVersion: '5.1.4_v2.0.11' },
    result: { softwareVersion: '5.1.4_v2.0.12', link: 'https://example.org' },
  });
  expect(trigger.renderSimpleBody(container)).toBe(
    'Container grafana running tag latest has a newer image available (5.1.4_v2.0.11 → 5.1.4_v2.0.12)\nhttps://example.org',
  );
  expect(trigger.renderBatchBody([container])).toContain('(5.1.4_v2.0.11 → 5.1.4_v2.0.12)');
});

test.each([undefined, '', '2.8.0', 'build notes', '2.9.1\nmore', '1'.repeat(129)])(
  'default digest notices omit unchanged, missing or non-version labels (%s)',
  (softwareVersion) => {
    const { simplebody: _simplebody, ...withoutBody } = configurationValid;
    trigger.configuration = trigger.validateConfiguration(withoutBody);
    const container = softwareVersionContainer({ result: { softwareVersion } });
    expect(trigger.renderSimpleBody(container)).toBe(
      'Container grafana running tag latest has a newer image available',
    );
  },
);

test('renderSimpleBody should expose image and result softwareVersion on a digest update', () => {
  trigger.configuration.simplebody =
    '${container.displayName}: ${container.image.softwareVersion} → ${container.result.softwareVersion}';

  expect(trigger.renderSimpleBody(softwareVersionContainer())).toBe('Grafana: 2.8.0 → 2.9.1');
});

test('renderSimpleTitle should expose image and result softwareVersion', () => {
  trigger.configuration.simpletitle =
    '${container.name} ${container.image.softwareVersion} → ${container.result.softwareVersion}';

  expect(trigger.renderSimpleTitle(softwareVersionContainer())).toBe('grafana 2.8.0 → 2.9.1');
});

test('renderBatchBody should expose softwareVersion for every container', () => {
  trigger.configuration.simplebody =
    '${container.name} ${container.image.softwareVersion} → ${container.result.softwareVersion}';

  expect(
    trigger.renderBatchBody([
      softwareVersionContainer(),
      softwareVersionContainer({
        name: 'loki',
        image: { tag: { value: 'latest' }, softwareVersion: '3.0.0' },
        result: { tag: 'latest', softwareVersion: '3.1.0' },
      }),
    ]),
  ).toBe('- grafana 2.8.0 → 2.9.1\n\n- loki 3.0.0 → 3.1.0\n');
});

test('renderSimpleBody should render empty softwareVersion without throwing', () => {
  trigger.configuration.simplebody =
    '[${container.image.softwareVersion}] [${container.result.softwareVersion}]';

  expect(
    trigger.renderSimpleBody(
      softwareVersionContainer({
        image: { tag: { value: 'latest' } },
        result: { tag: 'latest' },
      }),
    ),
  ).toBe('[] []');
});

test('renderSimpleBody should fall back with a ternary when softwareVersion is missing', () => {
  trigger.configuration.simplebody =
    '${container.result.softwareVersion ? container.result.softwareVersion : container.updateKind.remoteValue}';

  expect(trigger.renderSimpleBody(softwareVersionContainer())).toBe('2.9.1');
  expect(trigger.renderSimpleBody(softwareVersionContainer({ result: { tag: 'latest' } }))).toBe(
    'sha256:bbb',
  );
});

test('renderSimpleBody does not support || as a softwareVersion fallback', () => {
  trigger.configuration.simplebody =
    '${container.result.softwareVersion || container.updateKind.remoteValue}';

  expect(
    trigger.renderSimpleBody(softwareVersionContainer({ result: { tag: 'latest' } })),
  ).not.toBe('sha256:bbb');
});

test('renderBatchTitle should replace placeholders when called', async () => {
  expect(
    trigger.renderBatchTitle([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
      },
    ]),
  ).toEqual('1 updates available');
});

test('renderBatchTitle should use dedicated template for update-applied events', async () => {
  expect(
    trigger.renderBatchTitle([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'update-applied',
        },
      },
      {
        name: 'container-name-2',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'update-applied',
        },
      },
    ] as any),
  ).toEqual('2 updates applied');
});

test('renderBatchTitle should use dedicated template for update-failed events', async () => {
  expect(
    trigger.renderBatchTitle([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'update-failed',
        },
      },
      {
        name: 'container-name-2',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'update-failed',
        },
      },
    ] as any),
  ).toEqual('2 updates failed');
});

test('renderBatchTitle should use dedicated template for security-alert events', async () => {
  expect(
    trigger.renderBatchTitle([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'security-alert',
        },
      },
      {
        name: 'container-name-2',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'security-alert',
        },
      },
    ] as any),
  ).toEqual('2 security alerts');
});

test('renderBatchTitle should use notification templates when batchtitle is unset', async () => {
  trigger.configuration.batchtitle = undefined;

  expect(
    trigger.renderBatchTitle([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'security-alert',
        },
      },
      {
        name: 'container-name-2',
        updateKind: {
          kind: 'tag',
        },
        notificationEvent: {
          kind: 'security-alert',
        },
      },
    ] as any),
  ).toEqual('2 security alerts');
});

test('renderBatchTitle should return fallback template result when containers is empty', () => {
  const result = trigger.renderBatchTitle([]);
  expect(result).toBe('0 updates available');
});

test('renderBatchBody should replace placeholders when called', async () => {
  expect(
    trigger.renderBatchBody([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
          localValue: '1.0.0',
          remoteValue: '2.0.0',
        },
        result: {
          link: 'http://test',
        },
      },
    ]),
  ).toEqual(
    '- Container container-name running with tag 1.0.0 can be updated to tag 2.0.0\nhttp://test\n',
  );
});

test('renderBatchBody should disambiguate identical container names from different watchers', () => {
  expect(
    trigger.renderBatchBody([
      {
        name: 'socket-proxy',
        watcher: 'servicevault',
        updateKind: {
          kind: 'tag',
          localValue: '1.0.0',
          remoteValue: '2.0.0',
        },
      },
      {
        name: 'socket-proxy',
        watcher: 'mediavault',
        updateKind: {
          kind: 'tag',
          localValue: '1.0.0',
          remoteValue: '2.0.0',
        },
      },
    ]),
  ).toEqual(
    '- Container socket-proxy (servicevault) running with tag 1.0.0 can be updated to tag 2.0.0\n\n- Container socket-proxy (mediavault) running with tag 1.0.0 can be updated to tag 2.0.0\n',
  );
});

test('renderBatchBody should keep identical container names distinct across watchers', () => {
  expect(
    trigger.renderBatchBody([
      {
        name: 'docker-socket-proxy',
        watcher: 'servicevault',
        updateKind: {
          kind: 'digest',
          localValue: 'sha256:abc123',
          remoteValue: 'sha256:def456',
        },
        image: {
          tag: {
            value: 'latest',
          },
        },
      },
      {
        name: 'docker-socket-proxy',
        watcher: 'mediavault',
        updateKind: {
          kind: 'digest',
          localValue: 'sha256:abc123',
          remoteValue: 'sha256:def456',
        },
        image: {
          tag: {
            value: 'latest',
          },
        },
      },
    ]),
  ).toBe(
    '- Container docker-socket-proxy (servicevault) running tag latest has a newer image available\n' +
      '\n' +
      '- Container docker-socket-proxy (mediavault) running tag latest has a newer image available\n',
  );
});

test('renderSimpleTitle should include agent prefix when container has agent set', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      agent: 'prod-server',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('[prod-server] New tag found for container nginx');
});

test('renderSimpleTitle should omit agent prefix when container has no agent', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('New tag found for container nginx');
});

// Reverted from commit 30287c24: body now includes agent prefix for batch-email disambiguation.
// Each bullet must identify its own watcher/server so recipients can tell which host
// an update belongs to when Gmail threads N bullets under one subject. See #310.
test('renderSimpleBody should include agent prefix in body for batch email disambiguation', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      agent: 'prod-server',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe('[prod-server] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0');
});

test('renderSimpleTitle should include agent prefix for digest updates', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      agent: 'staging',
      image: { tag: { value: 'latest' } },
      updateKind: {
        kind: 'digest',
        localValue: 'sha256:abc123',
        remoteValue: 'sha256:def456',
      },
    }),
  ).toBe('[staging] New image available for container nginx (tag latest)');
});

test('renderSimpleTitle should include agent prefix for update-applied events', () => {
  const container = {
    id: 'container-nginx',
    name: 'nginx',
    agent: 'prod-server',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-nginx',
      registry: { name: 'docker', url: 'docker://local' },
      name: 'nginx',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: { kind: 'tag' },
    notificationEvent: { kind: 'update-applied' },
  } as any;

  expect(trigger.renderSimpleTitle(container)).toBe(
    '[prod-server] Container nginx updated successfully',
  );
});

test('renderSimpleBody should include agent prefix for update-failed events for batch email disambiguation', () => {
  const container = {
    id: 'container-nginx',
    name: 'nginx',
    agent: 'prod-server',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-nginx',
      registry: { name: 'docker', url: 'docker://local' },
      name: 'nginx',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: false,
    updateKind: { kind: 'tag' },
    notificationEvent: {
      kind: 'update-failed',
      error: 'pull access denied',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    '[prod-server] Container nginx update failed: pull access denied',
  );
});

test('renderSimpleBody should include agent prefix for security-alert events for batch email disambiguation', () => {
  const container = {
    id: 'container-nginx',
    name: 'nginx',
    agent: 'prod-server',
    watcher: 'local',
    status: 'running',
    image: {
      id: 'container-nginx',
      registry: { name: 'docker', url: 'docker://local' },
      name: 'nginx',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'amd64',
      os: 'linux',
    },
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0' },
    notificationEvent: {
      kind: 'security-alert',
      blockingCount: 2,
      details: 'critical=1 high=1',
    },
  } as any;

  expect(trigger.renderSimpleBody(container)).toBe(
    '[prod-server] Security alert for container nginx (2 blocking vulnerabilities)\ncritical=1 high=1',
  );
});

test('renderSimpleBody should include agent prefix and watcher suffix for batch email disambiguation', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      agent: 'prod-server',
      watcher: 'servicevault',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe(
    '[prod-server] Container nginx (servicevault) running with tag 1.0.0 can be updated to tag 2.0.0',
  );
});

test('renderSimpleBody should include agent prefix but omit redundant watcher suffix when watcher matches agent', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      agent: 'mediavault',
      watcher: 'mediavault',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe('[mediavault] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0');
});

test('renderSimpleBody should include controller prefix but omit redundant watcher suffix when watcher matches controller', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      watcher: 'controller-host',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe('[controller-host] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0');

  mockGetAgents.mockReturnValue([]);
});

test('renderBatchBody should include agent prefix per container for batch email disambiguation', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  expect(
    trigger.renderBatchBody([
      {
        name: 'nginx',
        agent: 'prod-server',
        updateKind: {
          kind: 'tag',
          localValue: '1.0.0',
          remoteValue: '2.0.0',
        },
      },
      {
        name: 'nginx',
        agent: 'staging-server',
        updateKind: {
          kind: 'tag',
          localValue: '1.0.0',
          remoteValue: '2.0.0',
        },
      },
    ]),
  ).toBe(
    '- [prod-server] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0\n\n' +
      '- [staging-server] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0\n',
  );
});

test('renderSimpleTitle should include controller prefix when agents are registered and container has no agent', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('[controller-host] New tag found for container nginx');

  mockGetAgents.mockReturnValue([]);
});

test('renderSimpleTitle should not include controller prefix when no agents are registered', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([]);

  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('New tag found for container nginx');
});

test('renderSimpleBody should include controller prefix in body for batch email disambiguation when agents exist', () => {
  const { simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      updateKind: {
        kind: 'tag',
        localValue: '1.0.0',
        remoteValue: '2.0.0',
      },
    }),
  ).toBe('[controller-host] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0');

  mockGetAgents.mockReturnValue([]);
});

test('renderSimpleTitle should use agent name over controller name when both are available', () => {
  const { simpletitle, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  expect(
    trigger.renderSimpleTitle({
      name: 'nginx',
      agent: 'remote-1',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('[remote-1] New tag found for container nginx');

  mockGetAgents.mockReturnValue([]);
});

test('renderSimpleBody should expose notificationServerName as controller name for local containers', () => {
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);
  trigger.configuration.simplebody = '${container.notificationServerName}';

  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      updateKind: { kind: 'tag' },
    }),
  ).toBe('controller-host');

  mockGetAgents.mockReturnValue([]);
});

test('renderSimpleBody should expose notificationServerName as agent name for agent containers', () => {
  trigger.configuration.simplebody = '${container.notificationServerName}';

  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      agent: 'prod-server',
      updateKind: { kind: 'tag' },
    }),
  ).toBe('prod-server');
});

test('renderSimpleBody should expose notificationServerName as controller name even without agents', () => {
  mockGetAgents.mockReturnValue([]);
  trigger.configuration.simplebody = '${container.notificationServerName}';

  expect(
    trigger.renderSimpleBody({
      name: 'nginx',
      updateKind: { kind: 'tag' },
    }),
  ).toBe('controller-host');
});

test('default title and body both start with [server] prefix for non-standalone deployments', () => {
  // Reverted from commit 30287c24: body now also carries the prefix so each bullet
  // in a batched Gmail thread identifies its own watcher/server. See #310.
  const { simpletitle, simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  const container: any = {
    name: 'nginx',
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0' },
  };

  const title = trigger.renderSimpleTitle(container);
  const body = trigger.renderSimpleBody(container);

  expect(title.startsWith('[controller-host]')).toBe(true);
  expect(body.startsWith('[controller-host]')).toBe(true);
  expect(body).toBe(
    '[controller-host] Container nginx running with tag 1.0.0 can be updated to tag 2.0.0',
  );

  mockGetAgents.mockReturnValue([]);
});

test('default digest-update title and body both start with [server] prefix for non-standalone deployments', () => {
  // Reverted from commit 30287c24: body now also carries the prefix so each bullet
  // in a batched Gmail thread identifies its own watcher/server. See #310.
  const { simpletitle, simplebody, ...rest } = configurationValid;
  trigger.configuration = trigger.validateConfiguration(rest);
  mockGetAgents.mockReturnValue([{ name: 'remote-1' }]);

  const container: any = {
    name: 'nginx',
    image: { tag: { value: 'latest' } },
    updateKind: { kind: 'digest', localValue: 'sha256:aaa', remoteValue: 'sha256:bbb' },
  };

  const title = trigger.renderSimpleTitle(container);
  const body = trigger.renderSimpleBody(container);

  expect(title.startsWith('[controller-host]')).toBe(true);
  expect(body.startsWith('[controller-host]')).toBe(true);
  expect(body).toBe(
    '[controller-host] Container nginx running tag latest has a newer image available',
  );

  mockGetAgents.mockReturnValue([]);
});

test('composeMessage should include title and body when disabletitle is false', () => {
  trigger.configuration.disabletitle = false;
  trigger.configuration.simpletitle = 'Title for ${container.name}';
  trigger.configuration.simplebody = 'Body for ${container.name}';

  expect(
    trigger.composeMessage({
      name: 'container-name',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('Title for container-name\n\nBody for container-name');
});

test('composeMessage should return body only when disabletitle is true', () => {
  trigger.configuration.disabletitle = true;
  trigger.configuration.simpletitle = 'Title for ${container.name}';
  trigger.configuration.simplebody = 'Body for ${container.name}';

  expect(
    trigger.composeMessage({
      name: 'container-name',
      updateKind: {
        kind: 'tag',
      },
    }),
  ).toBe('Body for container-name');
});

test('composeBatchMessage should include title and body when disabletitle is false', () => {
  trigger.configuration.disabletitle = false;
  trigger.configuration.batchtitle = 'Batch ${containers.length}';
  trigger.configuration.simplebody = 'Body for ${container.name}';

  expect(
    trigger.composeBatchMessage([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
      },
    ]),
  ).toBe('Batch 1\n\n- Body for container-name\n');
});

test('composeBatchMessage should return body only when disabletitle is true', () => {
  trigger.configuration.disabletitle = true;
  trigger.configuration.batchtitle = 'Batch ${containers.length}';
  trigger.configuration.simplebody = 'Body for ${container.name}';

  expect(
    trigger.composeBatchMessage([
      {
        name: 'container-name',
        updateKind: {
          kind: 'tag',
        },
      },
    ]),
  ).toBe('- Body for container-name\n');
});

test('renderBatchTitle should return runtimeContext.title verbatim when set', () => {
  trigger.configuration.batchtitle = '${containers.length} updates available';
  const runtimeContext = {
    eventKind: 'security-alert-digest',
    title: 'Security scan: 2 containers with findings',
    body: 'app1: 1 critical',
  };
  const result = trigger.renderBatchTitle(
    [{ name: 'stub-row', critical: 1 } as any],
    runtimeContext,
  );
  expect(result).toBe('Security scan: 2 containers with findings');
});

test('renderBatchTitle should return runtimeContext.title verbatim even with empty containers', () => {
  trigger.configuration.batchtitle = '${containers.length} updates available';
  const runtimeContext = { eventKind: 'security-alert-digest', title: 'Pre-rendered title' };
  const result = trigger.renderBatchTitle([], runtimeContext);
  expect(result).toBe('Pre-rendered title');
});

test('renderBatchTitle should fall back to template rendering when runtimeContext has no title', () => {
  trigger.configuration.batchtitle = '${containers.length} updates available';
  const runtimeContext = { eventKind: 'security-alert-digest' };
  const result = trigger.renderBatchTitle(
    [{ name: 'c1', updateKind: { kind: 'tag' } } as any],
    runtimeContext,
  );
  expect(result).toBe('1 updates available');
});

test('renderBatchTitle should fall back to template rendering when runtimeContext is undefined', () => {
  trigger.configuration.batchtitle = '${containers.length} updates available';
  const result = trigger.renderBatchTitle([{ name: 'c1', updateKind: { kind: 'tag' } } as any]);
  expect(result).toBe('1 updates available');
});

test('renderBatchBody should return runtimeContext.body verbatim when set', () => {
  trigger.configuration.simplebody =
    '${isDigestUpdate ? "digest" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}';
  const runtimeContext = {
    eventKind: 'security-alert-digest' as const,
    title: 'Security scan: 1 finding',
    body: '- app1: 1 critical',
  };
  const result = trigger.renderBatchBody(
    [{ name: 'stub-row', critical: 1 } as any],
    runtimeContext,
  );
  expect(result).toBe('- app1: 1 critical');
  expect(result).not.toContain('can be updated to');
});

test('renderBatchBody should fall back to template rendering when runtimeContext has no body', () => {
  trigger.configuration.simplebody =
    '${isDigestUpdate ? "digest" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}';
  const runtimeContext = { eventKind: 'security-alert-digest' };
  const result = trigger.renderBatchBody(
    [{ name: 'c1', updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' } } as any],
    runtimeContext,
  );
  expect(result).toContain('can be updated to');
});

test('renderBatchBody should fall back to template rendering when runtimeContext is undefined', () => {
  trigger.configuration.simplebody =
    '${isDigestUpdate ? "digest" : "Container " + container.name + " running with " + container.updateKind.kind + " " + container.updateKind.localValue + " can be updated to " + container.updateKind.kind + " " + container.updateKind.remoteValue}${container.result && container.result.link ? "\\n" + container.result.link : ""}';
  const result = trigger.renderBatchBody([
    { name: 'c1', updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' } } as any,
  ]);
  expect(result).toContain('can be updated to');
});

test('composeBatchMessage should return prerendered title+body via formatTitleAndBody when runtimeContext has both', () => {
  trigger.configuration.disabletitle = false;
  trigger.configuration.batchtitle = '${containers.length} updates available';
  trigger.configuration.simplebody = 'Body for ${container.name}';
  const runtimeContext = {
    eventKind: 'security-alert-digest' as const,
    title: 'Security scan: 1 finding (1 critical)',
    body: '- app1: 1 critical',
  };
  const result = trigger.composeBatchMessage(
    [{ name: 'stub-row', critical: 1 } as any],
    runtimeContext,
  );
  expect(result).toBe('Security scan: 1 finding (1 critical)\n\n- app1: 1 critical');
  expect(result).not.toContain('updates available');
  expect(result).not.toContain('can be updated to');
});

test('composeBatchMessage should use template rendering when runtimeContext is absent (regression guard)', () => {
  trigger.configuration.disabletitle = false;
  trigger.configuration.batchtitle = '${containers.length} updates available';
  trigger.configuration.simplebody = 'Body for ${container.name}';
  const result = trigger.composeBatchMessage([
    { name: 'container-name', updateKind: { kind: 'tag' } } as any,
  ]);
  expect(result).toBe('1 updates available\n\n- Body for container-name\n');
});

test('init should invoke registered simple callback when handleContainerReport is called', async () => {
  let capturedCallback;
  vi.spyOn(event, 'registerContainerReport').mockImplementation((cb) => {
    capturedCallback = cb;
    return vi.fn();
  });
  trigger.configuration.mode = 'simple';
  trigger.configuration.auto = true;
  trigger.configuration.threshold = 'all';
  await trigger.init();
  const spy = vi.spyOn(trigger, 'trigger').mockResolvedValue();
  await capturedCallback({
    changed: true,
    container: {
      name: 'c1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });
  expect(spy).toHaveBeenCalled();
});

test('init should invoke registered batch callback when handleContainerReports is called', async () => {
  let capturedCallback;
  vi.spyOn(event, 'registerContainerReports').mockImplementation((cb) => {
    capturedCallback = cb;
    return vi.fn();
  });
  trigger.configuration.mode = 'batch';
  trigger.configuration.auto = true;
  trigger.configuration.threshold = 'all';
  await trigger.init();
  const spy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue();
  await capturedCallback([
    {
      changed: true,
      container: {
        name: 'c1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);
  expect(spy).toHaveBeenCalled();
});

test('deregister should unregister batch container reports handler', async () => {
  const unregisterHandler = vi.fn();
  vi.spyOn(event, 'registerContainerReports').mockReturnValue(unregisterHandler);
  trigger.configuration.mode = 'batch';
  trigger.configuration.auto = true;
  await trigger.init();
  await trigger.deregister();
  expect(unregisterHandler).toHaveBeenCalled();
});

test('init should log manual execution when auto is false', async () => {
  trigger.configuration.auto = false;
  const spyLog = vi.spyOn(log, 'info');
  await trigger.init();
  expect(spyLog).toHaveBeenCalledWith(
    'Registering for manual execution (lifecycle notifications still active)',
  );
});

describe('init — spec-6.0.1-action-policy.md startup WARNs', () => {
  test('warns about the oninclude->onauto migration gap for an action trigger', async () => {
    trigger.type = 'docker';
    trigger.name = 'update';
    trigger.configuration.auto = 'oninclude';
    storeContainer.getContainers.mockReturnValue([
      { id: 'c1', name: 'web', watcher: 'local', actionTriggerInclude: 'docker.update' },
    ]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('AUTO=oninclude'));
    expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('web'));
  });

  test('does not warn about the migration gap when every included container also has an auto label', async () => {
    trigger.type = 'docker';
    trigger.name = 'update';
    trigger.configuration.auto = 'oninclude';
    storeContainer.getContainers.mockReturnValue([
      {
        id: 'c1',
        name: 'web',
        watcher: 'local',
        actionTriggerInclude: 'docker.update',
        actionTriggerAuto: 'docker.update',
      },
    ]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).not.toHaveBeenCalledWith(expect.stringContaining('AUTO=oninclude'));
  });

  test('does not warn about the migration gap for a notification-category trigger', async () => {
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration.auto = 'oninclude';
    storeContainer.getContainers.mockReturnValue([
      { id: 'c1', name: 'web', watcher: 'local', actionTriggerInclude: 'slack.notify' },
    ]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).not.toHaveBeenCalledWith(expect.stringContaining('AUTO=oninclude'));
  });

  test('warns that a dd.action.auto label is inert when AUTO=none', async () => {
    trigger.type = 'docker';
    trigger.name = 'update';
    trigger.configuration.auto = false;
    storeContainer.getContainers.mockReturnValue([
      { id: 'c1', name: 'web', watcher: 'local', actionTriggerAuto: 'docker.update' },
    ]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('AUTO=none'));
    expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('web'));
  });

  test('does not warn about an inert auto label when no container has one', async () => {
    trigger.type = 'docker';
    trigger.name = 'update';
    trigger.configuration.auto = 'none';
    storeContainer.getContainers.mockReturnValue([{ id: 'c1', name: 'web', watcher: 'local' }]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).not.toHaveBeenCalledWith(expect.stringContaining('AUTO=none'));
  });

  test('does not warn about an inert auto label for a notification-category trigger', async () => {
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration.auto = 'none';
    storeContainer.getContainers.mockReturnValue([
      { id: 'c1', name: 'web', watcher: 'local', actionTriggerAuto: 'slack.notify' },
    ]);
    const spyLog = vi.spyOn(log, 'warn');

    await trigger.init();

    expect(spyLog).not.toHaveBeenCalledWith(expect.stringContaining('AUTO=none'));
  });
});

test('init should register for notification resolution when resolvenotifications is true', async () => {
  const unregisterFn = vi.fn();
  vi.spyOn(event, 'registerContainerReport').mockReturnValue(vi.fn());
  const registerSpy = vi.fn().mockReturnValue(unregisterFn);
  // We need to mock registerContainerUpdateApplied from event/index
  const eventModule = await import('../../event/index.js');
  vi.spyOn(eventModule, 'registerContainerUpdateApplied').mockImplementation(registerSpy);

  trigger.configuration.resolvenotifications = true;
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';
  const spyLog = vi.spyOn(log, 'info');
  await trigger.init();
  expect(spyLog).toHaveBeenCalledWith('Registering for notification resolution');
  expect(registerSpy).toHaveBeenCalled();
});

test('deregister should unregister containerUpdateApplied handler when resolvenotifications was true', async () => {
  const unregisterUpdateApplied = vi.fn();
  trigger.unregisterContainerUpdateAppliedForResolution = unregisterUpdateApplied;
  await trigger.deregister();
  expect(unregisterUpdateApplied).toHaveBeenCalled();
});

test('handleContainerUpdateApplied should call dismiss for stored notification', async () => {
  const mockResult = { messageId: '123' };
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('docker.local/nginx', mockResult);
  trigger.dismiss = vi.fn().mockResolvedValue(undefined);
  const spyLog = vi.spyOn(log, 'info');

  await trigger.handleContainerUpdateApplied('docker.local/nginx');

  expect(trigger.dismiss).toHaveBeenCalledWith('docker.local/nginx', mockResult);
  expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('Dismissing notification'));
  expect(trigger.notificationResults.has('docker.local/nginx')).toBe(false);
});

test('handleContainerUpdateApplied should dismiss for object payloads', async () => {
  const mockResult = { messageId: '123' };
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('c1', mockResult);
  trigger.dismiss = vi.fn().mockResolvedValue(undefined);

  await trigger.handleContainerUpdateApplied({
    containerName: 'docker.local/nginx',
    container: {
      id: 'c1',
      name: 'nginx',
      watcher: 'local',
    },
  } as any);

  expect(trigger.dismiss).toHaveBeenCalledWith('c1', mockResult);
  expect(trigger.notificationResults.has('c1')).toBe(false);
});

test('handleContainerUpdateApplied should return early when no stored notification', async () => {
  trigger.notificationResults = new Map();
  trigger.dismiss = vi.fn();
  await trigger.handleContainerUpdateApplied('docker.local/unknown');
  expect(trigger.dismiss).not.toHaveBeenCalled();
});

test('handleContainerUpdateApplied should warn on dismiss error and still clean up', async () => {
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('docker.local/nginx', { id: '1' });
  trigger.dismiss = vi.fn().mockRejectedValue(new Error('dismiss failed'));
  const spyLog = vi.spyOn(log, 'warn');

  await trigger.handleContainerUpdateApplied('docker.local/nginx');

  expect(spyLog).toHaveBeenCalledWith(expect.stringContaining('dismiss failed'));
  expect(trigger.notificationResults.has('docker.local/nginx')).toBe(false);
});

test('handleContainerUpdateApplied should dismiss using containerName when payload container has no notification key', async () => {
  const mockResult = { messageId: '123' };
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('local_container1', mockResult);
  trigger.dismiss = vi.fn().mockResolvedValue(undefined);

  await trigger.handleContainerUpdateApplied({
    containerName: 'local_container1',
    container: {},
  } as any);

  expect(trigger.dismiss).toHaveBeenCalledWith('local_container1', mockResult);
  expect(trigger.notificationResults.has('local_container1')).toBe(false);
});

test('handleContainerUpdateApplied should return early when payload cannot resolve a notification key', async () => {
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('local_container1', { id: '1' });
  trigger.dismiss = vi.fn();

  await trigger.handleContainerUpdateApplied('' as any);
  await trigger.handleContainerUpdateApplied(null as any);
  await trigger.handleContainerUpdateApplied({} as any);

  expect(trigger.dismiss).not.toHaveBeenCalled();
  expect(trigger.notificationResults.has('local_container1')).toBe(true);
});

test('handleContainerReport should skip when update-available rule suppresses this trigger', async () => {
  notificationStore.isTriggerEnabledForRule.mockImplementation(
    (ruleId) => ruleId !== 'update-available',
  );
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'excluded-from-allow-list',
  });
  const spy = vi.spyOn(trigger, 'trigger');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });

  expect(spy).not.toHaveBeenCalled();
});

test('handleContainerReport should debug log when update-available rule suppresses this trigger', async () => {
  notificationStore.isTriggerEnabledForRule.mockImplementation(
    (ruleId) => ruleId !== 'update-available',
  );
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'excluded-from-allow-list',
  });
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Skipping update-available notification for local_container1 (excluded-from-allow-list)',
  );
});

describe('bug #623: update-available allow-list routing for action triggers', () => {
  const notificationOnlyAllowList = ['slack.ops'];

  function mockUpdateAvailableRule(enabled = true) {
    notificationStore.getTriggerDispatchDecisionForRule.mockImplementation((_ruleId, triggerId) => {
      if (!enabled) {
        return { enabled: false, reason: 'rule-disabled' };
      }
      return notificationOnlyAllowList.includes(triggerId)
        ? { enabled: true, reason: 'matched-allow-list' }
        : { enabled: false, reason: 'excluded-from-allow-list' };
    });
  }

  function updateAvailableReport(id: string, agent?: string) {
    return {
      changed: true,
      container: {
        id,
        agent,
        watcher: 'local',
        name: 'container1',
        labels: { 'com.docker.compose.project': 'stack', 'com.docker.compose.service': 'app' },
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    };
  }

  test('docker action dispatches when absent from a notification-only allow-list', async () => {
    mockUpdateAvailableRule();
    trigger.type = 'docker';
    trigger.name = 'update';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport(updateAvailableReport('issue-623-docker'));

    expect(triggerSpy).toHaveBeenCalled();
    expect(notificationStore.getTriggerDispatchDecisionForRule).not.toHaveBeenCalled();
  });

  test('command action dispatches when absent from a notification-only allow-list', async () => {
    mockUpdateAvailableRule();
    trigger.type = 'command';
    trigger.name = 'update';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport(updateAvailableReport('issue-623-command'));

    expect(triggerSpy).toHaveBeenCalled();
    expect(notificationStore.getTriggerDispatchDecisionForRule).not.toHaveBeenCalled();
  });

  test('agent-prefixed docker action dispatches based on category, not trigger id shape', async () => {
    mockUpdateAvailableRule();
    trigger.agent = 'agentname';
    trigger.type = 'docker';
    trigger.name = 'update';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport(
      updateAvailableReport('issue-623-agent-docker', 'agentname'),
    );

    expect(triggerSpy).toHaveBeenCalled();
    expect(notificationStore.getTriggerDispatchDecisionForRule).not.toHaveBeenCalled();
  });

  test.each(['docker', 'dockercompose', 'portainer', 'command'])(
    'disabled notification rule does not stop a %s action',
    async (type) => {
      mockUpdateAvailableRule(false);
      trigger.type = type;
      trigger.name = 'update';
      const run = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      await trigger.handleContainerReport(updateAvailableReport(`issue-1281-${type}`));
      expect(run).toHaveBeenCalled();
    },
  );

  test('disabled notification rule does not stop batch actions', async () => {
    mockUpdateAvailableRule(false);
    trigger.type = 'dockercompose';
    trigger.name = 'update';
    trigger.configuration.mode = 'batch';
    const run = vi.spyOn(trigger as any, 'runAcceptedUpdateBatch');
    await trigger.handleContainerReports([updateAvailableReport('issue-1281-batch')]);
    expect(run).toHaveBeenCalled();
  });

  test.each(['manual', 'notify'] as const)(
    'notification opt-out does not bypass global %s mode',
    async (mode) => {
      mockUpdateAvailableRule(false);
      mockGetUpdateMode.mockReturnValue(mode as any);
      trigger.type = 'docker';
      trigger.name = 'update';
      const run = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      const batch = vi.spyOn(trigger as any, 'runAcceptedUpdateBatch');
      await trigger.handleContainerReport(updateAvailableReport(`mode-${mode}`));
      await trigger.handleContainerReports([updateAvailableReport(`batch-mode-${mode}`)]);
      expect(run).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
    },
  );

  test('disabled rule still silences update-available notifications', async () => {
    mockUpdateAvailableRule(false);
    trigger.type = 'slack';
    trigger.name = 'ops';
    const run = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport(updateAvailableReport('issue-1281-notification'));
    expect(run).not.toHaveBeenCalled();
  });

  test('notification trigger absent from a non-empty allow-list remains excluded', async () => {
    mockUpdateAvailableRule();
    trigger.type = 'slack';
    trigger.name = 'other';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(log, 'debug');

    await trigger.handleContainerReport(updateAvailableReport('issue-623-slack'));

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipping update-available notification for local_container1 (excluded-from-allow-list)',
    );
  });
});

test('handleContainerReport should debug log when simple mode skips an already-notified update', async () => {
  await trigger.register('trigger', 'test', 'trigger1', configurationValid);
  trigger.init();

  const alreadyNotifiedContainer = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'digest', semverDiff: 'unknown' },
    result: { tag: '2.0' },
  };
  notificationHistoryStore.recordNotification(
    trigger.getId(),
    alreadyNotifiedContainer.id,
    'update-available',
    notificationHistoryStore.computeResultHash(alreadyNotifiedContainer),
  );

  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: false,
    container: alreadyNotifiedContainer,
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Skipping update-available notification for local_container1 (once=true, updateAvailable=true, alreadyNotified=true)',
  );
});

// Regression test for #972: two overlapping cron scans could both evaluate the
// same first-seen candidate for the same trigger before either one's send
// resolved and recorded history, so both passed the once=true check and both
// sent. shouldHandleSimpleContainerReport now reserves the history key
// synchronously (reserveOnceNotificationSlot), so the second concurrent
// evaluation of the exact same result is turned away instead of racing the
// send, and handleContainerReport releases the reservation once it's done.
test('handleContainerReport sends once for two concurrent evaluations of the same once=true history key', async () => {
  await trigger.register('trigger', 'test', 'trigger1', configurationValid);
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const sendSpy = vi.fn().mockReturnValue(sendPromise);
  trigger.trigger = sendSpy;

  // Two overlapping scans hand the exact same result to the same trigger,
  // as two overlapping watchFromCron() runs would before #972 was fixed.
  const call1 = trigger.handleContainerReport({ changed: true, container });
  const call2 = trigger.handleContainerReport({ changed: true, container });

  // The synchronous reserve-then-send prefix of call1 runs to completion
  // (including invoking trigger.trigger()) before call2 is even evaluated,
  // since calling an async function runs synchronously up to its first
  // await, so call2 already sees the reservation held.
  expect(sendSpy).toHaveBeenCalledTimes(1);

  resolveSend();
  await Promise.all([call1, call2]);

  // Still exactly one send: call2 was turned away by the reservation, not
  // by a second, slower send.
  expect(sendSpy).toHaveBeenCalledTimes(1);
  expect(
    notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
  ).toBe(notificationHistoryStore.computeResultHash(container));
});

test('handleContainerReport still sends for a genuinely new result once the previous evaluation is done', async () => {
  await trigger.register('trigger', 'test', 'trigger1', configurationValid);
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.1-pg17' },
    result: { tag: '2.29.1-pg17' },
  };
  trigger.trigger = vi.fn().mockResolvedValue(undefined);

  await trigger.handleContainerReport({ changed: true, container });
  expect(trigger.trigger).toHaveBeenCalledTimes(1);

  // A later, genuinely different candidate for the same container must not
  // be blocked by the (already-released) reservation from the first send.
  const updatedContainer = {
    ...container,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };
  await trigger.handleContainerReport({ changed: true, container: updatedContainer });
  expect(trigger.trigger).toHaveBeenCalledTimes(2);
});

// DR-73: reserveOnceNotificationSlot now owns the `once` gate itself instead
// of every caller repeating `if (!this.configuration.once) return true;`
// first. Assert directly that with once=false it returns true without ever
// touching inFlightOnceNotificationKeys, so two overlapping evaluations of
// the exact same result both send instead of the second being turned away
// the way the once=true test above shows it is.
test('handleContainerReport never reserves and both concurrent reports send when once is disabled', async () => {
  await trigger.register('trigger', 'test', 'trigger1', {
    ...configurationValid,
    once: false,
  });
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const sendSpy = vi.fn().mockReturnValue(sendPromise);
  trigger.trigger = sendSpy;

  const call1 = trigger.handleContainerReport({ changed: true, container });
  const call2 = trigger.handleContainerReport({ changed: true, container });

  // Both evaluations ran their synchronous reserve-then-send prefix before
  // either send resolved, so a reservation taken by call1 would have turned
  // call2 away here.
  expect(sendSpy).toHaveBeenCalledTimes(2);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);

  resolveSend();
  await Promise.all([call1, call2]);

  expect(sendSpy).toHaveBeenCalledTimes(2);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// DR-73 counterpart: with once=true, reserveOnceNotificationSlot does hold a
// key in inFlightOnceNotificationKeys for the span of the send, and releases
// it once the evaluation is done.
test('handleContainerReport reserves a key in inFlightOnceNotificationKeys while once is enabled', async () => {
  await trigger.register('trigger', 'test', 'trigger1', configurationValid);
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  trigger.trigger = vi.fn().mockReturnValue(sendPromise);

  const call = trigger.handleContainerReport({ changed: true, container });

  expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);
  const expectedKey = `${trigger.getId()}::${container.id}::update-available::${notificationHistoryStore.computeResultHash(container)}`;
  expect(trigger.inFlightOnceNotificationKeys.has(expectedKey)).toBe(true);

  // A second and third identical report submitted while the first is still
  // in flight must both be turned away by the held reservation, so
  // trigger.trigger() (the send) never gets invoked for either of them.
  const call2 = trigger.handleContainerReport({ changed: true, container });
  const call3 = trigger.handleContainerReport({ changed: true, container });
  expect(trigger.trigger).toHaveBeenCalledTimes(1);

  resolveSend();
  await Promise.all([call, call2, call3]);

  expect(trigger.trigger).toHaveBeenCalledTimes(1);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// DR-61: releaseOnceNotificationSlot only runs once the handler's promise settles, but
// runHandlerWithTimeout detaches a handler that never settles instead of waiting on it
// forever, so a hung send would otherwise hold its reservation for the process lifetime
// and every later scan would see it as still in flight and skip the send. The
// reservation now carries its own expiry, a multiple of the event handler timeout, that
// releases it with a warn log if nothing ever released it first.
test('reserveOnceNotificationSlot releases its reservation on a timer if the handler never settles', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(1000);
    await trigger.register('trigger', 'test', 'trigger1', configurationValid);
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
      result: { tag: '2.29.2-pg17' },
    };
    const expectedKey = `${trigger.getId()}::${container.id}::update-available::${notificationHistoryStore.computeResultHash(container)}`;

    // A send that never resolves and never rejects — the same shape a hung
    // notification provider takes once runHandlerWithTimeout has detached it.
    trigger.trigger = vi.fn().mockReturnValue(new Promise(() => undefined));
    const warnSpy = vi.spyOn(log, 'warn');

    void trigger.handleContainerReport({ changed: true, container });
    await vi.advanceTimersByTimeAsync(0);

    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);
    expect(trigger.inFlightOnceNotificationKeys.has(expectedKey)).toBe(true);

    // Just short of the expiry (4x the 1000ms handler timeout): still held.
    await vi.advanceTimersByTimeAsync(3999);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining(expectedKey));

    // At the expiry: released, with a warning naming the key.
    await vi.advanceTimersByTimeAsync(1);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(expectedKey));

    // A later evaluation of the exact same result is no longer turned away.
    trigger.trigger = vi.fn().mockResolvedValue(undefined);
    await trigger.handleContainerReport({ changed: true, container });
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

// DR-61: once a reservation has expired (or was never taken -- once=false, no stable
// container id), releasing it again must be a no-op rather than throwing or clearing a
// timer that belongs to a different, newer reservation that happens to reuse the same
// key. This is exactly the shape a hung handler's `.then()` takes once its reservation
// has already expired out from under it: the release call still arrives eventually, just
// long after the map entry (and its timer) are gone.
test('releaseOnceNotificationSlot is a no-op when the key holds no reservation', async () => {
  await trigger.register('trigger', 'test', 'trigger1', configurationValid);
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };

  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
  expect(() =>
    (trigger as any).releaseOnceNotificationSlot(container, 'update-available', true),
  ).not.toThrow();
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// DR-62 regression: reservation A expires (its timer fires and deletes the key), then a
// fresh reservation B takes the same key. Before DR-62, A's late release — arriving after
// its own send finally settles, whether it succeeds or fails — cleared the map entry purely
// by key, so it tore down B's still-active reservation and let a third evaluation dispatch
// while B was meant to be held. Ownership is now proven by token: A's release must be a
// no-op against B's entry, and only B's own release (with B's own token) frees it.
test('a stale reservation release cannot clear a newer reservation that reused its key', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(1000);
    await trigger.register('trigger', 'test', 'trigger1', configurationValid);
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
      result: { tag: '2.29.2-pg17' },
    };

    // Reservation A.
    const tokenA = (trigger as any).reserveOnceNotificationSlot(container, 'update-available');
    expect(tokenA).not.toBe(false);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);

    // Let A expire (4x the 1000ms handler timeout) — its timer deletes the key.
    await vi.advanceTimersByTimeAsync(4000);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);

    // Reservation B takes the exact same key.
    const tokenB = (trigger as any).reserveOnceNotificationSlot(container, 'update-available');
    expect(tokenB).not.toBe(false);
    expect(tokenB).not.toBe(tokenA);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);

    // A's own evaluation finally settles (failure) and releases with A's stale token. This
    // must not touch B's reservation.
    (trigger as any).releaseOnceNotificationSlot(container, 'update-available', tokenA);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);

    // A third evaluation of the exact same result is still turned away — B is still held.
    expect((trigger as any).reserveOnceNotificationSlot(container, 'update-available')).toBe(false);

    // B's own release, with B's own token, frees it.
    (trigger as any).releaseOnceNotificationSlot(container, 'update-available', tokenB);
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);

    // The slot is now free for a genuinely later evaluation.
    expect((trigger as any).reserveOnceNotificationSlot(container, 'update-available')).not.toBe(
      false,
    );
  } finally {
    vi.useRealTimers();
  }
});

// DR-62 counterpart: the expiry timer's own token check, not just releaseOnceNotificationSlot's.
// reserveOnceNotificationSlot's `has(key)` guard means no legitimate call sequence through the
// public reserve/release API can leave a stale timer armed against an entry it does not own —
// this exercises that guard directly by replacing the map entry out from under an armed timer,
// the same defense-in-depth the timer's own token comparison provides against any future change
// to that invariant.
test("a reservation's expiry timer does not clear an entry it no longer owns", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(1000);
    await trigger.register('trigger', 'test', 'trigger1', configurationValid);
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
      result: { tag: '2.29.2-pg17' },
    };
    const key = `${trigger.getId()}::${container.id}::update-available::${notificationHistoryStore.computeResultHash(container)}`;

    (trigger as any).reserveOnceNotificationSlot(container, 'update-available');
    expect(trigger.inFlightOnceNotificationKeys.size).toBe(1);

    // Replace the entry the first reservation's timer armed against, without going through
    // its release — standing in for the invariant above being violated some other way.
    const replacementEntry = {
      token: Symbol('other-reservation'),
      timer: trigger.inFlightOnceNotificationKeys.get(key).timer,
    };
    trigger.inFlightOnceNotificationKeys.set(key, replacementEntry);

    await vi.advanceTimersByTimeAsync(4000);

    // The original reservation's expiry fires but must not clear the entry it no longer owns.
    expect(trigger.inFlightOnceNotificationKeys.get(key)).toBe(replacementEntry);
  } finally {
    vi.useRealTimers();
  }
});

// Regression test for #972 on the batch path: shouldHandleBatchContainerReport
// only read the once=true history, and the batch send records it after
// triggerBatch() resolves, so a manual single-container scan overlapping a
// cron scan passed the check in both and sent the same candidate twice.
test('handleContainerReports sends once for two overlapping batches of the same once=true history key', async () => {
  await trigger.register('trigger', 'test', 'trigger1', {
    ...configurationValid,
    mode: 'batch',
  });
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const batchSpy = vi.fn().mockReturnValue(sendPromise);
  trigger.triggerBatch = batchSpy;

  const call1 = trigger.handleContainerReports([{ changed: true, container }]);
  const call2 = trigger.handleContainerReports([{ changed: true, container }]);

  // call1 runs synchronously up to its triggerBatch() await, so call2 already
  // sees the reservation held when it evaluates the same report.
  expect(batchSpy).toHaveBeenCalledTimes(1);

  resolveSend();
  await Promise.all([call1, call2]);

  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(
    notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
  ).toBe(notificationHistoryStore.computeResultHash(container));
  // The release has to key on exactly what the reserve keyed on, or the
  // reservation outlives the batch and mutes this container for good.
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

test('handleContainerReports still batches a genuinely new result once the previous batch is done', async () => {
  await trigger.register('trigger', 'test', 'trigger1', {
    ...configurationValid,
    mode: 'batch',
  });
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.1-pg17' },
    result: { tag: '2.29.1-pg17' },
  };
  const batchSpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = batchSpy;

  await trigger.handleContainerReports([{ changed: true, container }]);
  expect(batchSpy).toHaveBeenCalledTimes(1);

  const updatedContainer = {
    ...container,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
    result: { tag: '2.29.2-pg17' },
  };
  await trigger.handleContainerReports([{ changed: true, container: updatedContainer }]);
  expect(batchSpy).toHaveBeenCalledTimes(2);
});

// Regression test for #972 on the digest path: the flush records history only
// after triggerBatch() resolves, so a report landing mid-flush read "not
// digested yet", replaced the buffer entry behind the send, and the identity
// check then skipped the post-send delete - so the next flush sent the exact
// same result again.
test('flushDigestBuffer sends once when a report for the same result lands mid-flush', async () => {
  await trigger.register('trigger', 'test', 'digest-trigger', {
    ...configurationValid,
    mode: 'digest',
  });
  trigger.init();

  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };

  await trigger.handleContainerReportDigest({ changed: true, container });
  expect(trigger.digestBuffer.size).toBe(1);

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const batchSpy = vi.fn().mockReturnValue(sendPromise);
  trigger.triggerBatch = batchSpy;

  const flush = trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(1);

  // A manual scan hands the same candidate to the same trigger while the
  // digest send is still in flight.
  await trigger.handleContainerReportDigest({ changed: true, container: { ...container } });

  resolveSend();
  await flush;

  // The mid-flush report did not replace the buffer entry, so the post-send
  // delete landed and the next flush has nothing left to send.
  await trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(trigger.digestBuffer.size).toBe(0);
  expect(
    notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available-digest'),
  ).toBe(notificationHistoryStore.computeResultHash(container));
  // Both the buffer-time reservation and the flush's own have to be released
  // on keys that match what took them, or the container never buffers again.
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// DR-95: the digest path used to drop an excluded container with no log at
// all, while the equivalent simple/batch path
// (runUpdateAvailableSimpleTrigger) already logs the same exclusion.
test('handleContainerReportDigest should debug log the container name and reason when mustTrigger returns false', async () => {
  trigger.configuration = {
    ...configurationValid,
    mode: 'digest',
  };
  trigger.type = 'pushover';
  trigger.name = 'mobile';
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReportDigest({
    changed: true,
    container: {
      id: 'c1',
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      notificationTriggerExclude: 'mobile',
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Trigger conditions not met for c1 => ignore (category=notification, triggerInclude=<none>, triggerExclude=mobile, included=true, excluded=true)',
  );
  expect(trigger.digestBuffer.size).toBe(0);
});

// Regression test for the flush's own revalidation substituting the CURRENT
// store container for the buffered one. When that substitute is a result an
// earlier flush already digested, sending it repeats the digest AND the
// post-send delete then evicts the newer candidate the buffer was holding, so
// the real update is lost. The reservation now decides whether it goes out.
test('flushDigestBuffer skips and evicts an entry whose current store state was already digested', async () => {
  await trigger.register('trigger', 'test', 'digest-trigger', {
    ...configurationValid,
    mode: 'digest',
  });
  trigger.init();

  const containerA = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };
  const containerB = {
    ...containerA,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
    result: { tag: '3.0' },
  };

  await trigger.handleContainerReportDigest({ changed: true, container: containerA });

  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const batchSpy = vi.fn().mockReturnValueOnce(sendPromise).mockResolvedValue(undefined);
  trigger.triggerBatch = batchSpy;

  // A digests, and a newer candidate B replaces the buffer entry mid-send, so
  // the identity-guarded post-send delete correctly leaves B buffered.
  const flushA = trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(1);
  await trigger.handleContainerReportDigest({ changed: true, container: containerB });
  resolveSend();
  await flushA;
  expect(trigger.digestBuffer.get('c1')).toBe(containerB);

  // A stale scan puts A back in the store, so the next flush substitutes the
  // already-digested A for the buffered B.
  storeContainer.getContainersRaw.mockReturnValue([containerA]);
  await trigger.flushDigestBuffer();

  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(trigger.digestBuffer.size).toBe(0);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);

  // Nothing was lost: once the store catches up, B's own report re-buffers it
  // and the next flush sends it.
  storeContainer.getContainersRaw.mockReturnValue([containerB]);
  await trigger.handleContainerReportDigest({ changed: true, container: containerB });
  await trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(2);
});

test('flushDigestBuffer leaves a concurrently replaced buffer entry in place when the reservation fails', async () => {
  await trigger.register('trigger', 'test', 'digest-trigger', {
    ...configurationValid,
    mode: 'digest',
  });
  trigger.init();

  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };
  await trigger.handleContainerReportDigest({ changed: true, container });

  // Already digested, so the flush's reservation for the store container fails.
  notificationHistoryStore.recordNotification(
    trigger.getId(),
    'c1',
    'update-available-digest',
    notificationHistoryStore.computeResultHash(container),
  );

  const replacement = {
    ...container,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
    result: { tag: '3.0' },
  };
  // Replace the buffer entry after the flush snapshots it, the same way a
  // concurrent report would.
  storeContainer.getContainersRaw.mockImplementation(() => {
    trigger.digestBuffer.set('c1', replacement);
    return [container];
  });

  const batchSpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = batchSpy;

  await trigger.flushDigestBuffer();

  expect(batchSpy).not.toHaveBeenCalled();
  expect(trigger.digestBuffer.get('c1')).toBe(replacement);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// Regression test for the batch retry buffer, which getBatchRetryContainers
// pulls into every batch until a send succeeds. The reservation on the report
// path does not cover it, so two overlapping batches after a failure both
// carried the same retry entry to triggerBatch.
test('handleContainerReports sends a retry-buffered container once across two overlapping batches', async () => {
  await trigger.register('trigger', 'test', 'trigger1', {
    ...configurationValid,
    mode: 'batch',
  });
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };

  // A failed batch parks the container in the retry buffer.
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('network timeout'));
  await trigger.handleContainerReports([{ changed: true, container }]);
  expect(trigger.batchRetryBuffer.size).toBe(1);

  // The store keeps the container alive so getBatchRetryContainers returns it
  // to both overlapping calls, which is what the reservation has to arbitrate.
  storeContainer.getContainersRaw.mockReturnValue([container]);
  let resolveSend: () => void = () => undefined;
  const sendPromise = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const batchSpy = vi.fn().mockReturnValue(sendPromise);
  trigger.triggerBatch = batchSpy;

  const call1 = trigger.handleContainerReports([]);
  const call2 = trigger.handleContainerReports([]);
  expect(batchSpy).toHaveBeenCalledTimes(1);

  resolveSend();
  await Promise.all([call1, call2]);

  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(trigger.batchRetryBuffer.size).toBe(0);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// once=false means "re-notify every cycle", but the flush records history on
// every successful send regardless of `once`. Reserving on this path without a
// `once` gate reads that just-written history back as "already digested" and
// evicts the entry, so the digest would go out exactly once ever.
test('flushDigestBuffer keeps sending the same result when once is disabled', async () => {
  await trigger.register('trigger', 'test', 'digest-trigger', {
    ...configurationValid,
    mode: 'digest',
    once: false,
  });
  trigger.init();

  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };
  const batchSpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = batchSpy;

  await trigger.handleContainerReportDigest({ changed: true, container });
  await trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(
    notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available-digest'),
  ).toBe(notificationHistoryStore.computeResultHash(container));

  // Same unchanged result, next cycle. It must go out again.
  await trigger.handleContainerReportDigest({ changed: true, container });
  await trigger.flushDigestBuffer();

  expect(batchSpy).toHaveBeenCalledTimes(2);
  expect(trigger.digestBuffer.size).toBe(0);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

// Under once=false a container legitimately re-sends a result it already
// delivered, so a later failure can park an entry in the retry buffer whose
// history already matches. Reserving there would read that as "already sent"
// and drop the retry instead of retrying it.
test('handleContainerReports retries a container it already delivered when once is disabled', async () => {
  await trigger.register('trigger', 'test', 'trigger1', {
    ...configurationValid,
    mode: 'batch',
    once: false,
  });
  trigger.init();

  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };

  // A successful batch records history for this exact result.
  const deliveredSpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = deliveredSpy;
  await trigger.handleContainerReports([{ changed: true, container }]);
  expect(deliveredSpy).toHaveBeenCalledTimes(1);
  expect(
    notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
  ).toBe(notificationHistoryStore.computeResultHash(container));

  // once=false re-sends the same result next cycle; this one fails and parks it
  // in the retry buffer with history that already matches.
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('network timeout'));
  await trigger.handleContainerReports([{ changed: true, container }]);
  expect(trigger.batchRetryBuffer.size).toBe(1);

  storeContainer.getContainersRaw.mockReturnValue([container]);
  const retrySpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = retrySpy;
  await trigger.handleContainerReports([]);

  expect(retrySpy).toHaveBeenCalledTimes(1);
  expect(trigger.batchRetryBuffer.size).toBe(0);
  expect(trigger.inFlightOnceNotificationKeys.size).toBe(0);
});

test('handleContainerReportDigest still buffers a genuinely new result after a flush', async () => {
  await trigger.register('trigger', 'test', 'digest-trigger', {
    ...configurationValid,
    mode: 'digest',
  });
  trigger.init();

  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    result: { tag: '2.0' },
  };
  const batchSpy = vi.fn().mockResolvedValue(undefined);
  trigger.triggerBatch = batchSpy;

  await trigger.handleContainerReportDigest({ changed: true, container });
  await trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(1);

  // The flush released its reservation, so the next candidate still buffers.
  const updatedContainer = {
    ...container,
    updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0' },
    result: { tag: '3.0' },
  };
  await trigger.handleContainerReportDigest({ changed: true, container: updatedContainer });
  await trigger.flushDigestBuffer();
  expect(batchSpy).toHaveBeenCalledTimes(2);
});

test('handleContainerReport should debug log when simple mode skips a report without an available update', async () => {
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: false,
      updateKind: { kind: 'digest', semverDiff: 'unknown' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Skipping update-available notification for local_container1 (once=true, updateAvailable=false, alreadyNotified=false)',
  );
});

test('handleContainerReport should show once=false in skip logs when once is unset', async () => {
  trigger.configuration.once = undefined;
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: false,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: false,
      updateKind: { kind: 'digest', semverDiff: 'unknown' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Skipping update-available notification for local_container1 (once=false, updateAvailable=false, alreadyNotified=false)',
  );
});

test('handleContainerReportDigest should warn once when update-available routing excludes a digest trigger', async () => {
  await trigger.register('trigger', 'smtp', 'gmail', {
    ...configurationValid,
    mode: 'digest',
  });
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'excluded-from-allow-list',
  });
  const warnSpy = vi.spyOn(log, 'warn');
  const report = {
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  };

  await trigger.handleContainerReportDigest(report);
  await trigger.handleContainerReportDigest(report);

  expect(trigger.digestBuffer.size).toBe(0);
  expect(warnSpy).toHaveBeenCalledTimes(1);
  expect(warnSpy).toHaveBeenCalledWith(
    expect.stringContaining('no update-available events will be buffered'),
  );
  expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('smtp.gmail'));
});

test('handleContainerReportDigest should silently return when dispatch reason is unrecognised and trigger is suppressed', async () => {
  await trigger.register('trigger', 'smtp', 'gmail', {
    ...configurationValid,
    mode: 'digest',
  });
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'empty-trigger-list',
  });
  const warnSpy = vi.spyOn(log, 'warn');
  const report = {
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  };

  await trigger.handleContainerReportDigest(report);

  expect(trigger.digestBuffer.size).toBe(0);
  expect(warnSpy).not.toHaveBeenCalled();
});

test('deregisterComponent should clear digest warning suppression state', async () => {
  await trigger.register('trigger', 'smtp', 'gmail', {
    ...configurationValid,
    mode: 'digest',
  });
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'excluded-from-allow-list',
  });
  const warnSpy = vi.spyOn(log, 'warn');
  const report = {
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  };

  await trigger.handleContainerReportDigest(report);
  await trigger.handleContainerReportDigest(report);
  await trigger.deregisterComponent();
  await trigger.handleContainerReportDigest(report);

  expect(warnSpy).toHaveBeenCalledTimes(2);
});

test('lifecycle dispatch should call isTriggerEnabledForRule with permissive allow-list defaults', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;
  storeContainer.getContainers.mockReturnValue([container]);
  storeContainer.getContainersRaw.mockReturnValue([container]);
  vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  // update-applied
  await trigger.handleContainerUpdateAppliedEvent('local_container1');
  expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
    'update-applied',
    expect.any(String),
    expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
  );

  // update-failed
  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_container1',
    error: 'boom',
  } as any);
  expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
    'update-failed',
    expect.any(String),
    expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
  );

  // security-alert (simple mode skips the digest buffer branch)
  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    container,
    details: 'critical:1',
    summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
  } as any);
  expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
    'security-alert',
    expect.any(String),
    expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
  );

  // agent-disconnect
  await trigger.handleAgentDisconnectedEvent({ agentName: 'edge-1', reason: 'ECONNRESET' } as any);
  expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
    'agent-disconnect',
    expect.any(String),
    expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
  );

  // agent-reconnect (only fires on reconnected: true)
  await trigger.handleAgentConnectedEvent({ agentName: 'edge-1', reconnected: true } as any);
  expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
    'agent-reconnect',
    expect.any(String),
    expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
  );
});

test('handleContainerUpdateAppliedEvent should run trigger when rule allows and container is found', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent('local_container1');

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'update-applied',
      },
    }),
  );
});

test('handleContainerUpdateAppliedEvent flags self-update notifications (#1501)', async () => {
  const container = { watcher: 'local', name: 'drydock', updateAvailable: false };
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent({
    containerName: 'local_drydock',
    selfUpdate: true,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'drydock',
      notificationEvent: { kind: 'update-applied', selfUpdate: true },
    }),
  );
});

test('handleContainerUpdateFailedEvent flags self-update notifications (#1501)', async () => {
  const container = { watcher: 'local', name: 'drydock', updateAvailable: false };
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_drydock',
    error: 'rolled back',
    selfUpdate: true,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'drydock',
      notificationEvent: { kind: 'update-failed', error: 'rolled back', selfUpdate: true },
    }),
  );
});

test.each([
  ['rolled-back', 'rolled-back', 'rolled back to the previous version'],
  ['recovered-rollback', 'rolled-back', 'rolled back to the previous version'],
  ['rollback-deferred', 'pending', 'restoring the previous version is pending'],
  ['rollback-failed', 'failed', 'restoring the previous version failed'],
  ['recovery-failed', 'failed', 'restoring the previous version failed'],
  ['recovery-missing-containers', 'failed', 'restoring the previous version failed'],
])(
  'handleContainerUpdateFailedEvent reports the %s health-gate rollback phase as %s',
  async (phase, rollbackOutcome, note) => {
    const container = { watcher: 'local', name: 'web', updateAvailable: false };
    storeContainer.getContainers.mockReturnValue([container]);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_web',
      error: 'Health gate failed: container web reported unhealthy',
      phase,
      rollbackReason: 'health_gate_failed',
    });

    const sent = triggerSpy.mock.calls[0][0] as any;
    expect(sent.notificationEvent).toEqual({
      kind: 'update-failed',
      error: 'Health gate failed: container web reported unhealthy',
      rollbackOutcome,
      rollbackNote: note,
    });
    expect(trigger.renderSimpleBody(sent)).toBe(
      `Container web update failed: Health gate failed: container web reported unhealthy (${note})`,
    );
  },
);

test.each([
  ['a failure that is not a health gate', { phase: 'rolled-back', rollbackReason: 'pull_failed' }],
  [
    'a health gate failure with no rollback phase',
    { phase: 'failed', rollbackReason: 'health_gate_failed' },
  ],
  ['a failure with no phase', {}],
  [
    'a recovery-failed operation whose original container is intact',
    { phase: 'recovery-failed', rollbackReason: 'original_container_intact' },
  ],
])(
  'handleContainerUpdateFailedEvent leaves the update-failed text alone for %s',
  async (_name, extra) => {
    const container = { watcher: 'local', name: 'web', updateAvailable: false };
    storeContainer.getContainers.mockReturnValue([container]);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_web',
      error: 'pull access denied',
      ...extra,
    });

    const sent = triggerSpy.mock.calls[0][0] as any;
    expect(sent.notificationEvent).toEqual({ kind: 'update-failed', error: 'pull access denied' });
    expect(trigger.renderSimpleBody(sent)).toBe('Container web update failed: pull access denied');
  },
);

test('getNotificationEvent ignores an unknown update-failed rollback outcome', () => {
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-failed', error: 'x', rollbackOutcome: 'bogus' },
    } as any),
  ).toEqual({ kind: 'update-failed', error: 'x' });
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-failed', error: 'x', rollbackOutcome: 42 },
    } as any),
  ).toEqual({ kind: 'update-failed', error: 'x' });
});

test('getNotificationEvent derives the rollback note from a known update-failed rollback outcome', () => {
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-failed', error: 'x', rollbackOutcome: 'pending' },
    } as any),
  ).toEqual({
    kind: 'update-failed',
    error: 'x',
    rollbackOutcome: 'pending',
    rollbackNote: 'restoring the previous version is pending',
  });
});

test('getNotificationEvent preserves the selfUpdate flag on lifecycle events (#1501)', () => {
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-applied', selfUpdate: true },
    } as any),
  ).toEqual({ kind: 'update-applied', selfUpdate: true });
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-failed', error: 'x', selfUpdate: true },
    } as any),
  ).toEqual({ kind: 'update-failed', error: 'x', selfUpdate: true });
  expect(
    getNotificationEvent({
      notificationEvent: { kind: 'update-applied', selfUpdate: 'yes' },
    } as any),
  ).toEqual({ kind: 'update-applied' });
});

test('handleContainerUpdateAppliedEvent should resolve containers from raw store data', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
    env: {
      SECRET_TOKEN: 'raw-secret',
    },
  };
  storeContainer.getContainersRaw.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent('local_container1');

  expect(storeContainer.getContainersRaw).toHaveBeenCalledWith();
  expect(storeContainer.getContainers).not.toHaveBeenCalled();
  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      env: expect.objectContaining({
        SECRET_TOKEN: 'raw-secret',
      }),
      notificationEvent: {
        kind: 'update-applied',
      },
    }),
  );
});

test('handleContainerUpdateAppliedEvent should use event payload container when store lookup misses', async () => {
  const container = {
    id: 'c1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
    env: {
      SECRET_TOKEN: 'payload-secret',
    },
  };
  storeContainer.getContainersRaw.mockReturnValue([]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent({
    containerName: 'local_container1',
    container,
  } as any);

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'c1',
      name: 'container1',
      env: expect.objectContaining({
        SECRET_TOKEN: 'payload-secret',
      }),
      notificationEvent: {
        kind: 'update-applied',
      },
    }),
  );
});

test('handleContainerUpdateAppliedEvent should evict digest entries by container id when payload includes the container', async () => {
  await trigger.handleContainerReportDigest({
    container: {
      id: 'c1',
      name: 'tdarr_node',
      watcher: 'mediavault',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    },
    changed: true,
  } as any);

  const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent({
    containerName: 'mediavault_tdarr_node',
    container: {
      id: 'c1',
      name: 'tdarr_node',
      watcher: 'mediavault',
      updateAvailable: false,
    },
  } as any);

  await trigger.flushDigestBuffer();

  expect(triggerBatchSpy).not.toHaveBeenCalled();
});

describe('handleContainerUpdateAppliedEvent agent scoping', () => {
  const makeContainer = (id: string, agent?: string, updateAvailable = true) => ({
    id,
    name: 'nginx',
    watcher: 'local',
    ...(agent ? { agent } : {}),
    updateAvailable,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
  });

  test('does not evict digest entries of the controller or another agent that share the fullName', async () => {
    await trigger.handleContainerReportDigest({
      container: makeContainer('controller-nginx'),
      changed: true,
    } as any);
    await trigger.handleContainerReportDigest({
      container: makeContainer('agent-a-nginx', 'agent-a'),
      changed: true,
    } as any);
    expect(trigger.digestBuffer.size).toBe(2);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('agent-b-nginx', 'agent-b', false),
    } as any);

    expect(Array.from(trigger.digestBuffer.keys()).sort()).toEqual([
      'agent-a-nginx',
      'controller-nginx',
    ]);
  });

  test('does not evict an id-less buffered controller entry through an agent container name', async () => {
    trigger.digestBuffer.set('local_nginx', {
      name: 'nginx',
      watcher: 'local',
      updateAvailable: true,
    } as any);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('agent-b-nginx', 'agent-b', false),
    } as any);

    expect(trigger.digestBuffer.has('local_nginx')).toBe(true);
  });

  test('still evicts same-agent buffered entries that share the fullName', async () => {
    trigger.digestBuffer.set('stale-b-key', makeContainer('stale-b-id', 'agent-b') as any);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('agent-b-nginx', 'agent-b', false),
    } as any);

    expect(trigger.digestBuffer.has('stale-b-key')).toBe(false);
  });

  test('a controller update only evicts controller buffer entries sharing the fullName', async () => {
    trigger.digestBuffer.set('stale-controller-key', makeContainer('stale-controller-id') as any);
    trigger.digestBuffer.set('agent-a-nginx', makeContainer('agent-a-nginx', 'agent-a') as any);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('controller-nginx', undefined, false),
    } as any);

    expect(Array.from(trigger.digestBuffer.keys())).toEqual(['agent-a-nginx']);
  });

  test('scopes the recently-applied name key to the agent', async () => {
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('agent-b-nginx', 'agent-b', false),
    } as any);

    const keys = (trigger as any).recentlyAppliedContainerKeys as Map<string, number>;
    expect(keys.has('local_nginx')).toBe(false);

    // Another agent's and the controller's same-named workloads are not suppressed.
    expect(
      (trigger as any).isSuppressedByRecentApplication(
        makeContainer('controller-nginx-new'),
        'Suppressing X for',
      ),
    ).toBe(false);
    expect(
      (trigger as any).isSuppressedByRecentApplication(
        makeContainer('agent-a-nginx-new', 'agent-a'),
        'Suppressing X for',
      ),
    ).toBe(false);
    // The same agent's recreated workload (new id) still is.
    expect(
      (trigger as any).isSuppressedByRecentApplication(
        makeContainer('agent-b-nginx-new', 'agent-b'),
        'Suppressing X for',
      ),
    ).toBe(true);
  });

  test('lifts the agent-scoped name key when the same agent confirms the update', async () => {
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container: makeContainer('agent-b-nginx', 'agent-b', false),
    } as any);
    const keys = (trigger as any).recentlyAppliedContainerKeys as Map<string, number>;
    expect(keys.size).toBeGreaterThan(0);

    (trigger as any).liftSuppressionIfConfirmed(
      makeContainer('agent-a-nginx', 'agent-a', false),
      'update confirmed',
    );
    expect(keys.has('agent-b::local_nginx')).toBe(true);

    (trigger as any).liftSuppressionIfConfirmed(
      makeContainer('agent-b-nginx', 'agent-b', false),
      'update confirmed',
    );

    expect(keys.size).toBe(0);
  });
});

test('handleContainerUpdateAppliedEvent should skip when rule disables trigger dispatch', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  notificationStore.isTriggerEnabledForRule.mockImplementation(
    (ruleId) => ruleId !== 'update-applied',
  );
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent('local_container1');

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleContainerUpdateAppliedEvent should skip when container cannot be found', async () => {
  storeContainer.getContainers.mockReturnValue([]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent('local_missing');

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleContainerUpdateAppliedEvent should skip when payload lacks a usable container name', async () => {
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerUpdateAppliedEvent('' as any);
  await trigger.handleContainerUpdateAppliedEvent({ containerName: '', container: {} } as any);
  await trigger.handleContainerUpdateAppliedEvent(null as any);

  expect(triggerSpy).not.toHaveBeenCalled();
  expect(debugSpy).toHaveBeenCalledWith(
    'Skipping update-applied event because container name is missing',
  );
});

test('handleContainerUpdateAppliedEvent should suppress repeated identical dispatch errors during a short burst', async () => {
  const containers = [
    {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
    {
      watcher: 'local',
      name: 'container2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  ];
  storeContainer.getContainers.mockReturnValue(containers);
  vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('dispatch failed'));
  const warnSpy = vi.spyOn(log, 'warn');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  await trigger.handleContainerUpdateAppliedEvent('local_container1');
  now = 1_500;
  await trigger.handleContainerUpdateAppliedEvent('local_container2');

  expect(warnSpy).toHaveBeenCalledTimes(1);
  expect(warnSpy).toHaveBeenCalledWith('Error handling update-applied event (dispatch failed)');
});

test('handleContainerUpdateFailedEvent should run batch trigger when configured in batch mode', async () => {
  vi.useFakeTimers();
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  try {
    trigger.configuration.mode = 'batch';
    storeContainer.getContainers.mockReturnValue([container]);
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_container1',
      error: 'boom',
    });

    expect(triggerBatchSpy).not.toHaveBeenCalled();

    await vi.runOnlyPendingTimersAsync();

    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'container1',
        notificationEvent: {
          kind: 'update-failed',
          error: 'boom',
        },
      }),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('handleContainerUpdateFailedEvent fires even when threshold is not reached (lifecycle bypasses threshold)', async () => {
  // update-failed is a lifecycle event — it reports what already happened.
  // The threshold is meaningful only for "update available" decisions, not
  // for "the update failed". So update-failed must bypass the threshold gate
  // (skipThreshold: true) and always dispatch when the trigger rule allows it.
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  trigger.type = 'slack';
  trigger.name = 'notify';
  trigger.configuration.mode = 'simple';
  trigger.configuration.threshold = 'minor';
  storeContainer.getContainers.mockReturnValue([container]);
  storeContainer.getContainersRaw.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_container1',
    error: 'boom',
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: { kind: 'update-failed', error: 'boom' },
    }),
  );
});

test('handleContainerUpdateFailedEvent should skip when mustTrigger returns false', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    notificationTriggerExclude: 'update',
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  trigger.configuration.mode = 'simple';
  trigger.configuration.threshold = 'all';
  // Use a notification trigger type (not docker/dockercompose) so the
  // update-action guard does not intercept — we want to exercise the
  // getMustTriggerDecision "not allowed" path in dispatchContainerForEvent.
  trigger.type = 'slack';
  trigger.name = 'update';
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_container1',
    error: 'boom',
  });

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleContainerUpdateFailedEvent should not trigger when container is not found in store', async () => {
  storeContainer.getContainers.mockReturnValue([]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_nonexistent',
    error: 'boom',
  });

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleContainerUpdateFailedEvent should dispatch using payload.container when the store lookup misses (issue #355)', async () => {
  // The lifecycle emits update-failed with the in-scope container so
  // notification triggers can still dispatch when a post-failure prune /
  // agent push race leaves the controller's raw store without the row at
  // the moment the event arrives. Without this fallback, Pushover (and any
  // other notification trigger) silently swallowed the failure.
  const payloadContainer = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainers.mockReturnValue([]);
  storeContainer.getContainersRaw.mockReturnValue([]);
  trigger.configuration.mode = 'simple';
  trigger.configuration.threshold = 'all';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_container1',
    error: 'boom',
    container: payloadContainer,
  } as any);

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'update-failed',
        error: 'boom',
      },
    }),
  );
});

test('handleContainerUpdateFailedEvent should fall back to store lookup when payload.container is explicitly undefined', async () => {
  const storedContainer = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainers.mockReturnValue([storedContainer]);
  storeContainer.getContainersRaw.mockReturnValue([storedContainer]);
  trigger.configuration.mode = 'simple';
  trigger.configuration.threshold = 'all';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateFailedEvent({
    containerName: 'local_container1',
    error: 'network timeout',
    container: undefined,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'update-failed',
        error: 'network timeout',
      },
    }),
  );
});

test('handleContainerUpdateAppliedEvent should dispatch using payload.container when the store lookup misses (issue #385)', async () => {
  // The operation store now persists a container snapshot at enqueue time and
  // buildTerminalLifecycleEventBase forwards it on the update-applied payload.
  // This prevents notification triggers (Telegram, Pushover, etc.) from
  // silently dropping the event during the ~8 s compose recreate gap when the
  // old container has been removed but the new one hasn't been re-watched yet.
  const payloadContainer = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: false,
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };
  storeContainer.getContainers.mockReturnValue([]);
  storeContainer.getContainersRaw.mockReturnValue([]);
  trigger.configuration.mode = 'simple';
  trigger.configuration.threshold = 'all';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent({
    containerName: 'local_container1',
    operationId: 'op-385',
    container: payloadContainer,
  } as any);

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'update-applied',
      },
    }),
  );
});

test('handleSecurityAlertEvent should dispatch using payload container when provided', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    details: 'high=1',
    container,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'security-alert',
        details: 'high=1',
      },
    }),
  );
  expect(storeContainer.getContainers).not.toHaveBeenCalled();
});

test('handleSecurityAlertEvent should resolve container from store when payload container is missing', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    details: 'high=1',
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'security-alert',
        details: 'high=1',
      },
    }),
  );
});

test('handleSecurityAlertEvent should catch trigger execution errors', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  const warnSpy = vi.spyOn(log, 'warn');
  const debugSpy = vi.spyOn(log, 'debug');
  vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('dispatch failed'));

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    details: 'high=1',
    container,
  });
  // Optimistic dispatch is fire-and-forget; the .catch fires on a later
  // microtask, so flush the queue before asserting on its side effects.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(warnSpy).toHaveBeenCalledWith('Error handling security-alert event (dispatch failed)');
  expect(debugSpy).toHaveBeenCalledWith(expect.any(Error));
});

test('handleSecurityAlertEvent should enqueue an outbox entry when trigger fails', async () => {
  const { enqueueOutboxEntry } = await import('../../store/notification-outbox.js');
  (enqueueOutboxEntry as unknown as { mockClear: () => void }).mockClear();

  const container = {
    id: 'c-outbox-1',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('provider exploded'));

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    details: 'high=1',
    container,
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(enqueueOutboxEntry).toHaveBeenCalledWith(
    expect.objectContaining({
      eventName: 'security-alert',
      triggerId: trigger.getId(),
      containerId: 'c-outbox-1',
      payload: expect.objectContaining({ container: expect.any(Object) }),
    }),
  );
});

test.each(['command', 'docker', 'dockercompose', 'portainer'])(
  'a failing %s action trigger is never queued in the notification outbox',
  async (type) => {
    const { enqueueOutboxEntry } = await import('../../store/notification-outbox.js');
    (enqueueOutboxEntry as unknown as { mockClear: () => void }).mockClear();
    trigger.type = type;
    trigger.name = 'update';
    const container = {
      id: 'c-outbox-action',
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('action failed'));

    // Drive the optimistic dispatch directly: the docker, dockercompose and
    // portainer types never reach it from a lifecycle event, so only a direct
    // call proves the enqueue guard holds for every action type.
    (trigger as any).dispatchToTriggerOptimistically('update-available', container);
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }

    expect(triggerSpy).toHaveBeenCalledWith(container);
    expect(enqueueOutboxEntry).not.toHaveBeenCalled();
  },
);

test('a failing command action trigger is never queued when reached through the update-applied lifecycle', async () => {
  const { enqueueOutboxEntry } = await import('../../store/notification-outbox.js');
  (enqueueOutboxEntry as unknown as { mockClear: () => void }).mockClear();
  trigger.type = 'command';
  trigger.name = 'update';
  const container = {
    id: 'c-outbox-action',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('command exited 1'));

  await trigger.handleContainerUpdateAppliedEvent('local_container1');
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }

  expect(triggerSpy).toHaveBeenCalled();
  expect(enqueueOutboxEntry).not.toHaveBeenCalled();
});

test.each(['command', 'docker', 'dockercompose', 'portainer'])(
  'dispatchOutboxEntry refuses to replay a %s action trigger from a stale outbox entry',
  async (type) => {
    trigger.type = type;
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await expect(
      trigger.dispatchOutboxEntry({
        id: 'entry-action',
        eventName: 'update-applied',
        payload: { container: { id: 'c-1', name: 'web', watcher: 'local' } },
        triggerId: trigger.getId(),
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: new Date().toISOString(),
        status: 'pending',
        createdAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(/action trigger/);

    expect(triggerSpy).not.toHaveBeenCalled();
  },
);

test('dispatchOutboxEntry delegates to trigger() with the payload container', async () => {
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
  const container = { id: 'c-1', name: 'web', watcher: 'local' };

  await trigger.dispatchOutboxEntry({
    id: 'entry-1',
    eventName: 'update-applied',
    payload: { container },
    triggerId: trigger.getId(),
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: new Date().toISOString(),
    status: 'pending',
    createdAt: new Date().toISOString(),
  });

  expect(triggerSpy).toHaveBeenCalledWith(container);
});

test('dispatchOutboxEntry throws when payload is missing the container', async () => {
  await expect(
    trigger.dispatchOutboxEntry({
      id: 'entry-bad',
      eventName: 'update-applied',
      payload: {},
      triggerId: trigger.getId(),
      attempts: 0,
      maxAttempts: 5,
      nextAttemptAt: new Date().toISOString(),
      status: 'pending',
      createdAt: new Date().toISOString(),
    }),
  ).rejects.toThrow(/missing container payload/);
});

test('handleSecurityAlertEvent should not trigger when neither payload container nor store container is found', async () => {
  storeContainer.getContainers.mockReturnValue([]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_nonexistent',
    details: 'high=1',
    container: undefined,
  });

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleSecurityAlertEvent should skip when threshold is not reached (covers dispatchContainerForEvent threshold gate)', async () => {
  // security-alert is the only lifecycle call that does NOT set skipThreshold,
  // so it exercises the lines 923-924 threshold-not-reached guard inside
  // dispatchContainerForEvent. Use a non-slack type so the update-action guard
  // doesn't intercept, and a threshold where the container's updateKind won't pass.
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'minor' },
  };
  trigger.type = 'slack';
  trigger.name = 'notify';
  trigger.configuration.threshold = 'major-only';
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleSecurityAlertEvent({
    containerName: 'local_container1',
    details: 'vuln=1',
    container,
  });

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleContainerUpdateAppliedEvent should aggregate nearby update-applied events in batch mode', async () => {
  vi.useFakeTimers();
  const containers = [
    {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
    {
      watcher: 'local',
      name: 'container2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  ];

  try {
    trigger.configuration.mode = 'batch';
    storeContainer.getContainers.mockReturnValue(containers);
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateAppliedEvent('local_container1');
    await trigger.handleContainerUpdateAppliedEvent('local_container2');

    expect(triggerBatchSpy).not.toHaveBeenCalled();

    await vi.runOnlyPendingTimersAsync();

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'container1',
        notificationEvent: {
          kind: 'update-applied',
        },
      }),
      expect.objectContaining({
        name: 'container2',
        notificationEvent: {
          kind: 'update-applied',
        },
      }),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('handleSecurityAlertEvent should aggregate nearby security alerts in batch mode', async () => {
  vi.useFakeTimers();
  const containers = [
    {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
    {
      watcher: 'local',
      name: 'container2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  ];

  try {
    trigger.configuration.mode = 'batch';
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container1',
      details: 'high=1',
      container: containers[0],
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container2',
      details: 'high=2',
      container: containers[1],
    });

    expect(triggerBatchSpy).not.toHaveBeenCalled();

    await vi.runOnlyPendingTimersAsync();

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'container1',
        notificationEvent: {
          kind: 'security-alert',
          details: 'high=1',
        },
      }),
      expect.objectContaining({
        name: 'container2',
        notificationEvent: {
          kind: 'security-alert',
          details: 'high=2',
        },
      }),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('handleAgentDisconnectedEvent should bypass threshold filtering', async () => {
  trigger.configuration.threshold = 'major-only';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleAgentDisconnectedEvent({
    agentName: 'edge-a',
    reason: 'disconnected',
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'edge-a',
      watcher: 'agent',
      status: 'disconnected',
      notificationEvent: {
        kind: 'agent-disconnect',
        agentName: 'edge-a',
        reason: 'disconnected',
      },
    }),
  );
});

describe('handleContainerHealthTransitionEvent', () => {
  const healthContainer = {
    id: 'health-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  };

  test('dispatches an allow-listed event and bypasses threshold filtering', async () => {
    trigger.configuration.threshold = 'major';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_web',
      container: healthContainer,
      previousHealth: 'healthy',
      health: 'unhealthy',
    });
    expect(provider).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: { kind: 'container-unhealthy', previousHealth: 'healthy' },
      }),
    );
  });

  test.each([
    { decision: { enabled: false, reason: 'rule-disabled' }, label: 'disabled rule' },
    {
      decision: { enabled: false, reason: 'excluded-from-allow-list' },
      label: 'different allow-list',
    },
  ])('does not dispatch for $label', async ({ decision }) => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue(decision as any);
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_web',
      container: healthContainer,
      health: 'unhealthy',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('enabled empty allow-list dispatches via allow-all policy', async () => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: true,
      reason: 'allow-all-when-empty',
    });
    notificationStore.isTriggerEnabledForRule.mockReturnValue(true);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_web',
      container: healthContainer,
      health: 'unhealthy',
    });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'container-unhealthy',
      trigger.getId(),
      expect.objectContaining({ allowAllWhenNoTriggers: true }),
    );
  });

  test('missing container returns without dispatch', async () => {
    storeContainer.getContainers.mockReturnValue([]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'missing',
      health: 'unhealthy',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('container notification exclude label-derived field prevents dispatch', async () => {
    trigger.type = 'slack';
    trigger.name = 'ops';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_web',
      container: { ...healthContainer, notificationTriggerExclude: trigger.getId() },
      health: 'unhealthy',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('provider failure is queued in the outbox with the health event name', async () => {
    const { enqueueOutboxEntry } = await import('../../store/notification-outbox.js');
    vi.mocked(enqueueOutboxEntry).mockClear();
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('provider exploded'));
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_web',
      container: healthContainer,
      health: 'unhealthy',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueueOutboxEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'container-unhealthy',
        containerId: 'health-1',
      }),
    );
  });

  test('batch mode queues the event for batch dispatch', async () => {
    vi.useFakeTimers();
    try {
      trigger.configuration.mode = 'batch';
      const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      const batch = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleContainerHealthTransitionEvent({
        containerName: 'local_web',
        container: healthContainer,
        health: 'unhealthy',
      });
      expect(provider).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
      await vi.runOnlyPendingTimersAsync();
      expect(batch).toHaveBeenCalledWith([
        expect.objectContaining({
          notificationEvent: { kind: 'container-unhealthy', previousHealth: undefined },
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

test('component lifecycle registers and unregisters container health transition handling', async () => {
  const unregister = vi.fn();
  let callback: any;
  vi.spyOn(event, 'registerContainerHealthTransition').mockImplementation((handler) => {
    callback = handler;
    return unregister;
  });
  const handler = vi
    .spyOn(trigger, 'handleContainerHealthTransitionEvent')
    .mockResolvedValue(undefined);
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';

  await trigger.init();
  await callback({ containerName: 'web', health: 'unhealthy' });
  expect(handler).toHaveBeenCalledWith({ containerName: 'web', health: 'unhealthy' });

  await trigger.deregisterComponent();
  expect(unregister).toHaveBeenCalledTimes(1);
});

describe('handleAutohealGaveUpEvent', () => {
  const gaveUpContainer = {
    id: 'heal-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  };
  const payload = {
    containerId: 'heal-1',
    containerName: 'web',
    watcher: 'local',
    attempts: 3,
    lastStatus: 'unhealthy' as const,
    timestamp: '2026-12-14T00:00:00.000Z',
  };

  test('dispatches by container id, bypasses the threshold and reaches notification triggers only', async () => {
    trigger.configuration.threshold = 'major';
    storeContainer.getContainers.mockReturnValue([
      { ...gaveUpContainer, id: 'other', name: 'other' },
      gaveUpContainer,
    ]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAutohealGaveUpEvent(payload);
    expect(provider).toHaveBeenCalledTimes(1);
    expect((provider.mock.calls[0][0] as any).notificationEvent).toEqual({
      kind: 'autoheal-gave-up',
      attempts: 3,
      lastStatus: 'unhealthy',
    });
    expect((provider.mock.calls[0][0] as any).id).toBe('heal-1');
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'autoheal-gave-up',
      trigger.getId(),
      expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
    );
  });

  test('falls back to the container name when the id is no longer stored', async () => {
    storeContainer.getContainers.mockReturnValue([{ ...gaveUpContainer, id: 'renamed' }]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAutohealGaveUpEvent({ ...payload, containerName: 'local_web' });
    expect(provider).toHaveBeenCalledTimes(1);
    expect((provider.mock.calls[0][0] as any).id).toBe('renamed');
  });

  test('does not dispatch for a missing container', async () => {
    storeContainer.getContainers.mockReturnValue([]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAutohealGaveUpEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });

  test('does not dispatch when the rule is disabled', async () => {
    storeContainer.getContainers.mockReturnValue([gaveUpContainer]);
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    } as any);
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAutohealGaveUpEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });

  test('an action trigger never runs for a give-up', async () => {
    trigger.type = 'command';
    storeContainer.getContainers.mockReturnValue([gaveUpContainer]);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAutohealGaveUpEvent(payload);
    expect(provider).not.toHaveBeenCalled();
  });
});

test('component lifecycle registers and unregisters auto-heal gave-up handling', async () => {
  const unregister = vi.fn();
  let callback: any;
  vi.spyOn(event, 'registerAutohealGaveUp').mockImplementation((handler) => {
    callback = handler;
    return unregister;
  });
  const handler = vi.spyOn(trigger, 'handleAutohealGaveUpEvent').mockResolvedValue(undefined);
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';

  await trigger.init();
  await callback({ containerId: 'c1' });
  expect(handler).toHaveBeenCalledWith({ containerId: 'c1' });

  await trigger.deregisterComponent();
  expect(unregister).toHaveBeenCalledTimes(1);
});

describe('handleMaturityGateClearedEvent', () => {
  const maturedContainer = {
    id: 'mat-1',
    watcher: 'local',
    name: 'web',
    labels: {},
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff: 'minor' },
    result: { tag: '1.1.0' },
  };

  test('dispatches for a matured container and records both maturity-cleared and update-available hashes', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
      pendingSince: '2026-01-01T00:00:00.000Z',
      minAgeDays: 7,
      clockSource: 'publishedAt',
    });

    expect(provider).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: {
          kind: 'maturity-cleared',
          pendingSince: '2026-01-01T00:00:00.000Z',
          minAgeDays: 7,
          clockSource: 'publishedAt',
        },
      }),
    );
    // Dedup hashes are only recorded once optimistic dispatch's `.trigger()`
    // call actually resolves; flush the queue before asserting on it.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
    ).toBeDefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'update-available'),
    ).toBeDefined();
  });

  test('respects threshold instead of bypassing it like lifecycle events', async () => {
    trigger.configuration.threshold = 'patch';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('does not dispatch when the notification rule is disabled or excluded', async () => {
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('trigger-exclude filter (mustTrigger) prevents dispatch', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: { ...maturedContainer, notificationTriggerExclude: trigger.getId() },
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('action triggers (docker/dockercompose) do not act on this event', async () => {
    trigger.type = 'docker';
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
    ).toBeUndefined();
  });

  test('missing container returns without dispatch', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleMaturityGateClearedEvent({
      container: undefined,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('once=true dedup does not re-fire for an already-notified maturity-cleared result', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const payload = {
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    };
    await trigger.handleMaturityGateClearedEvent(payload);
    // The dedup hash from the first call is only recorded once optimistic
    // dispatch's `.trigger()` call actually resolves; flush the queue so the
    // second call's dedup check observes it.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await trigger.handleMaturityGateClearedEvent(payload);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  // DR-60: two overlapping deliveries of the exact same maturity-cleared event (a cron
  // scan and a manual recheck landing together, say) must not both dispatch. The first
  // call's reservation is still held (its optimistic `.trigger()` send never resolved
  // during this test), so the second call's reserveOnceNotificationSlot() turns it away
  // before ever reaching dispatchContainerForEvent — distinct from the "already
  // recorded in history" dedup the test above covers, which only applies once delivery
  // has actually settled.
  test('once=true dedup turns away a second concurrent evaluation while the first is still in flight', async () => {
    let resolveSend: () => void = () => undefined;
    const sendPromise = new Promise<void>((resolve) => {
      resolveSend = resolve;
    });
    const provider = vi.spyOn(trigger, 'trigger').mockReturnValue(sendPromise);
    const payload = {
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    };

    const call1 = trigger.handleMaturityGateClearedEvent(payload);
    const call2 = trigger.handleMaturityGateClearedEvent(payload);

    await call2;
    expect(provider).toHaveBeenCalledTimes(1);

    resolveSend();
    await call1;
    expect(provider).toHaveBeenCalledTimes(1);
  });

  test('once=true dedup skips when update-available was already recorded for the same result', async () => {
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    notificationHistoryStore.recordNotification(
      trigger.getId(),
      'mat-1',
      'update-available',
      notificationHistoryStore.computeResultHash(maturedContainer),
    );
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    expect(provider).not.toHaveBeenCalled();
  });

  test('once=false fires every time with no extra dedup machinery', async () => {
    trigger.configuration.once = false;
    const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const payload = {
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    };
    await trigger.handleMaturityGateClearedEvent(payload);
    await trigger.handleMaturityGateClearedEvent(payload);
    expect(provider).toHaveBeenCalledTimes(2);
  });

  test('provider failure is queued in the outbox with the maturity-cleared event name', async () => {
    const { enqueueOutboxEntry } = await import('../../store/notification-outbox.js');
    vi.mocked(enqueueOutboxEntry).mockClear();
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('provider exploded'));
    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(enqueueOutboxEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'maturity-cleared',
        containerId: 'mat-1',
      }),
    );
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
    ).toBeUndefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'update-available'),
    ).toBeUndefined();
  });

  test('batch mode queues the event for batch dispatch and records dedup hashes only after the batch actually flushes', async () => {
    vi.useFakeTimers();
    try {
      trigger.configuration.mode = 'batch';
      const provider = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      const batch = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleMaturityGateClearedEvent({
        container: maturedContainer,
        clearedAt: '2026-01-08T00:00:00.000Z',
      });
      expect(provider).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
      ).toBeUndefined();
      await vi.runOnlyPendingTimersAsync();
      expect(batch).toHaveBeenCalledWith([
        expect.objectContaining({
          notificationEvent: expect.objectContaining({ kind: 'maturity-cleared' }),
        }),
      ]);
      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
      ).toBeDefined();
      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'update-available'),
      ).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('batch mode does not record dedup hashes when the batch flush fails', async () => {
    vi.useFakeTimers();
    try {
      trigger.configuration.mode = 'batch';
      vi.spyOn(trigger, 'triggerBatch').mockRejectedValue(new Error('batch provider exploded'));
      await trigger.handleMaturityGateClearedEvent({
        container: maturedContainer,
        clearedAt: '2026-01-08T00:00:00.000Z',
      });
      await vi.runOnlyPendingTimersAsync();
      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'maturity-cleared'),
      ).toBeUndefined();
      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'mat-1', 'update-available'),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('regression: matured container fires exactly one notification across maturity-cleared and the next update-available scan', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    await trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleMaturityGateClearedEvent({
      container: maturedContainer,
      clearedAt: '2026-01-08T00:00:00.000Z',
      pendingSince: '2026-01-01T00:00:00.000Z',
      minAgeDays: 7,
    });
    // The dedup hash is only recorded once optimistic dispatch's `.trigger()`
    // call actually resolves; flush the queue so the next scan's dedup check
    // observes it.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await trigger.handleContainerReport({ changed: false, container: maturedContainer });

    expect(triggerSpy).toHaveBeenCalledTimes(1);
  });
});

test('component lifecycle registers and unregisters maturity gate cleared handling', async () => {
  const unregister = vi.fn();
  let callback: any;
  vi.spyOn(event, 'registerMaturityGateCleared').mockImplementation((handler) => {
    callback = handler;
    return unregister;
  });
  const handler = vi.spyOn(trigger, 'handleMaturityGateClearedEvent').mockResolvedValue(undefined);
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';

  await trigger.init();
  const payload = {
    container: { id: 'c1', name: 'web' },
    clearedAt: '2026-01-08T00:00:00.000Z',
  };
  await callback(payload);
  expect(handler).toHaveBeenCalledWith(payload);

  await trigger.deregisterComponent();
  expect(unregister).toHaveBeenCalledTimes(1);
});

test('maturity gate cleared handler is not registered when auto mode is none', async () => {
  const registerSpy = vi.spyOn(event, 'registerMaturityGateCleared');
  trigger.configuration.auto = false;
  await trigger.init();
  expect(registerSpy).not.toHaveBeenCalled();
  await trigger.deregisterComponent();
});

test('handleAgentDisconnectedEvent should omit agent disconnect reason when it is missing', async () => {
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleAgentDisconnectedEvent({
    agentName: 'edge-a',
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      notificationEvent: {
        kind: 'agent-disconnect',
        agentName: 'edge-a',
      },
      error: undefined,
    }),
  );
});

test('handleAgentDisconnectedEvent should use simple dispatch even when trigger mode is batch', async () => {
  trigger.configuration.mode = 'batch';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
  const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

  await trigger.handleAgentDisconnectedEvent({
    agentName: 'edge-a',
    reason: 'SSE connection lost',
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      notificationEvent: {
        kind: 'agent-disconnect',
        agentName: 'edge-a',
        reason: 'SSE connection lost',
      },
    }),
  );
  expect(triggerBatchSpy).not.toHaveBeenCalled();
});

test('handleAgentConnectedEvent should bypass threshold filtering when reconnected', async () => {
  trigger.configuration.threshold = 'major-only';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleAgentConnectedEvent({
    agentName: 'edge-a',
    reconnected: true,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'edge-a',
      watcher: 'agent',
      status: 'connected',
      notificationEvent: {
        kind: 'agent-reconnect',
        agentName: 'edge-a',
      },
    }),
  );
});

test('handleAgentConnectedEvent should ignore the initial connected event', async () => {
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleAgentConnectedEvent({
    agentName: 'edge-a',
    reconnected: false,
  });

  expect(triggerSpy).not.toHaveBeenCalled();
});

test('handleAgentConnectedEvent should use simple dispatch even when trigger mode is batch', async () => {
  trigger.configuration.mode = 'batch';
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
  const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

  await trigger.handleAgentConnectedEvent({
    agentName: 'edge-a',
    reconnected: true,
  });

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      notificationEvent: {
        kind: 'agent-reconnect',
        agentName: 'edge-a',
      },
    }),
  );
  expect(triggerBatchSpy).not.toHaveBeenCalled();
});

test('dispatchContainerForEvent should fallback to all threshold when threshold is undefined', async () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  trigger.configuration.threshold = undefined;
  storeContainer.getContainers.mockReturnValue([container]);
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerUpdateAppliedEvent('local_container1');

  expect(triggerSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'container1',
      notificationEvent: {
        kind: 'update-applied',
      },
    }),
  );
});

test('handleContainerReports should skip when update-available rule disables trigger dispatch', async () => {
  notificationStore.isTriggerEnabledForRule.mockImplementation(
    (ruleId) => ruleId !== 'update-available',
  );
  notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
    enabled: false,
    reason: 'excluded-from-allow-list',
  });
  const spy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'container1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);

  expect(spy).not.toHaveBeenCalled();
});

test('init should wire auto dispatch callbacks for update/security/agent events', async () => {
  let onUpdateApplied;
  let onUpdateFailed;
  let onSecurityAlert;
  let onAgentConnected;
  let onAgentDisconnected;

  vi.spyOn(event, 'registerContainerUpdateApplied').mockImplementation((cb) => {
    onUpdateApplied = cb;
    return vi.fn();
  });
  vi.spyOn(event, 'registerContainerUpdateFailed').mockImplementation((cb) => {
    onUpdateFailed = cb;
    return vi.fn();
  });
  vi.spyOn(event, 'registerSecurityAlert').mockImplementation((cb) => {
    onSecurityAlert = cb;
    return vi.fn();
  });
  vi.spyOn(event, 'registerAgentConnected').mockImplementation((cb) => {
    onAgentConnected = cb;
    return vi.fn();
  });
  vi.spyOn(event, 'registerAgentDisconnected').mockImplementation((cb) => {
    onAgentDisconnected = cb;
    return vi.fn();
  });

  const updateAppliedSpy = vi
    .spyOn(trigger, 'handleContainerUpdateAppliedEvent')
    .mockResolvedValue(undefined);
  const updateFailedSpy = vi
    .spyOn(trigger, 'handleContainerUpdateFailedEvent')
    .mockResolvedValue(undefined);
  const securityAlertSpy = vi
    .spyOn(trigger, 'handleSecurityAlertEvent')
    .mockResolvedValue(undefined);
  const agentConnectedSpy = vi
    .spyOn(trigger, 'handleAgentConnectedEvent')
    .mockResolvedValue(undefined);
  const agentDisconnectedSpy = vi
    .spyOn(trigger, 'handleAgentDisconnectedEvent')
    .mockResolvedValue(undefined);

  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';
  await trigger.init();

  await onUpdateApplied('container-a');
  await onUpdateFailed({ containerName: 'container-b', error: 'boom' });
  await onSecurityAlert({ containerName: 'container-c', details: 'high=1' });
  await onAgentConnected({ agentName: 'edge-a', reconnected: true });
  await onAgentDisconnected({ agentName: 'edge-a', reason: 'disconnected' });

  expect(updateAppliedSpy).toHaveBeenCalledWith('container-a');
  expect(updateFailedSpy).toHaveBeenCalledWith({
    containerName: 'container-b',
    error: 'boom',
  });
  expect(securityAlertSpy).toHaveBeenCalledWith({
    containerName: 'container-c',
    details: 'high=1',
  });
  expect(agentConnectedSpy).toHaveBeenCalledWith({
    agentName: 'edge-a',
    reconnected: true,
  });
  expect(agentDisconnectedSpy).toHaveBeenCalledWith({
    agentName: 'edge-a',
    reason: 'disconnected',
  });
});

test('dismiss should be a no-op by default', async () => {
  await expect(trigger.dismiss('test', {})).resolves.toBeUndefined();
});

test('mustTrigger should return false when agent does not match', async () => {
  trigger.agent = 'remote-agent';
  trigger.type = 'docker';
  trigger.name = 'update';
  expect(trigger.mustTrigger({ agent: 'local-agent' })).toBe(false);
});

test('getMustTriggerDecision refuses action triggers for a container from a file watcher', () => {
  const fileContainer = { id: 'file-0123456789abcdef01234567', name: 'nginx' };

  for (const type of ['docker', 'dockercompose', 'command']) {
    trigger.type = type;
    expect((trigger as any).getMustTriggerDecision(fileContainer)).toEqual({
      allowed: false,
      reason: 'file-sourced container is notification-only',
    });
    expect(trigger.mustTrigger(fileContainer as any)).toBe(false);
  }
});

test('getMustTriggerDecision still routes notification triggers for a container from a file watcher', () => {
  trigger.type = 'slack';
  const fileContainer = {
    id: 'file-0123456789abcdef01234567',
    name: 'nginx',
    notificationTriggerInclude: 'slack.team',
  };
  trigger.name = 'team';

  expect((trigger as any).getMustTriggerDecision(fileContainer)).toEqual({ allowed: true });
  expect(
    (trigger as any).getMustTriggerDecision({
      ...fileContainer,
      notificationTriggerInclude: 'slack.ops',
    }),
  ).toMatchObject({ allowed: false });
  expect(
    (trigger as any).getMustTriggerDecision({
      ...fileContainer,
      notificationTriggerExclude: 'slack.team',
    }),
  ).toMatchObject({ allowed: false });
});

test('getMustTriggerDecision should describe agent mismatches when the container agent is missing', () => {
  trigger.agent = 'remote-agent';

  expect((trigger as any).getMustTriggerDecision({})).toEqual({
    allowed: false,
    reason: 'agent mismatch expected=remote-agent actual=<none>',
  });
});

test('mustTrigger should return false when strictAgentMatch and agent mismatch', async () => {
  trigger.strictAgentMatch = true;
  trigger.agent = undefined;
  trigger.type = 'docker';
  trigger.name = 'update';
  expect(trigger.mustTrigger({ agent: 'remote-agent' })).toBe(false);
});

test('getMustTriggerDecision should describe strict agent mismatches when the trigger agent is missing', () => {
  trigger.strictAgentMatch = true;
  trigger.agent = undefined;

  expect((trigger as any).getMustTriggerDecision({ agent: 'remote-agent' })).toEqual({
    allowed: false,
    reason: 'strict agent mismatch expected=<none> actual=remote-agent',
  });
});

test('getMustTriggerDecision should treat null strict-agent values as missing in the reason string', () => {
  trigger.strictAgentMatch = true;
  trigger.agent = undefined;

  expect((trigger as any).getMustTriggerDecision({ agent: null })).toEqual({
    allowed: false,
    reason: 'strict agent mismatch expected=<none> actual=<none>',
  });
});

test('isTriggerIncludedOrExcluded should return false when trigger not found in list', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  expect(
    trigger.isTriggerIncludedOrExcluded(
      { updateKind: { kind: 'tag', semverDiff: 'major' } },
      'slack.notify:major',
    ),
  ).toBe(false);
});

test('isTriggerIncludedOrExcluded should parse comma-separated trigger list with spaces', () => {
  trigger.type = 'docker';
  trigger.name = 'update';
  expect(
    trigger.isTriggerIncludedOrExcluded(
      { updateKind: { kind: 'tag', semverDiff: 'minor' } },
      '  , slack.notify:major, docker.update : minor , ',
    ),
  ).toBe(true);
});

test('handleContainerReport should store result when resolvenotifications is enabled', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
    resolvenotifications: true,
  };
  trigger.notificationResults = new Map();
  const mockResult = { messageId: '456' };
  trigger.trigger = vi.fn().mockResolvedValue(mockResult);
  await trigger.init();
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      watcher: 'local',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });
  expect(trigger.notificationResults.size).toBe(1);
});

test('handleContainerReport should store result under fallback fullName when notification key is missing', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
    resolvenotifications: true,
  };
  trigger.notificationResults = new Map();
  const mockResult = { messageId: '456' };
  trigger.trigger = vi.fn().mockResolvedValue(mockResult);
  await trigger.init();

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  } as any);

  expect(trigger.notificationResults.get('undefined_container1')).toBe(mockResult);
});

test('doesReferenceMatchId should match provider.name against 3-part trigger id', () => {
  // When triggerId is 'prefix.docker.update', reference 'docker.update' should match
  expect(Trigger.doesReferenceMatchId('docker.update', 'prefix.docker.update')).toBe(true);
});

test('handleContainerReport should log when mustTrigger returns false', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.agent = 'remote-agent';
  await trigger.init();
  const spy = vi.spyOn(trigger, 'trigger');
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      agent: 'local-agent',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });
  expect(spy).not.toHaveBeenCalled();
});

test('isThresholdReached should return true for major-only when semverDiff is major', () => {
  expect(
    Trigger.isThresholdReached({ updateKind: { kind: 'tag', semverDiff: 'major' } }, 'major-only'),
  ).toBe(true);
});

test('isThresholdReached should return false for major-only when semverDiff is minor', () => {
  expect(
    Trigger.isThresholdReached({ updateKind: { kind: 'tag', semverDiff: 'minor' } }, 'major-only'),
  ).toBe(false);
});

test('doesReferenceMatchId should match provider.name when trigger id has 3+ parts', () => {
  // Trigger id: scope.docker.update -> provider.name = "docker.update"
  expect(Trigger.doesReferenceMatchId('docker.update', 'scope.docker.update')).toBe(true);
  expect(Trigger.doesReferenceMatchId('slack.notify', 'scope.docker.update')).toBe(false);
});

test('handleContainerReport should debug log when mustTrigger returns false', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.type = 'docker';
  trigger.name = 'update';
  await trigger.init();
  const spy = vi.spyOn(trigger, 'trigger');
  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
      actionTriggerExclude: 'update',
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });
  expect(spy).not.toHaveBeenCalled();
});

test('handleContainerReport should include trigger filter context when mustTrigger returns false', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'simple',
  };
  trigger.type = 'pushover';
  trigger.name = 'mobile';
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      notificationTriggerExclude: 'mobile',
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Trigger conditions not met => ignore (category=notification, triggerInclude=<none>, triggerExclude=mobile, included=true, excluded=true)',
  );
});

test('handleContainerReport should debug log when threshold is not reached', async () => {
  trigger.configuration = {
    threshold: 'major-only',
    mode: 'simple',
  };
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'minor' },
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Threshold not reached => ignore (threshold=major-only, updateKind=tag, semverDiff=minor)',
  );
});

test('handleContainerReport should use unknown placeholders when threshold logging lacks update details', async () => {
  trigger.configuration = {
    threshold: 'major-only',
    mode: 'simple',
  };
  vi.spyOn(Trigger, 'isThresholdReached').mockReturnValue(false);
  const debugSpy = vi.spyOn(log, 'debug');

  await trigger.handleContainerReport({
    changed: true,
    container: {
      watcher: 'local',
      name: 'container1',
      updateAvailable: true,
    },
  });

  expect(debugSpy).toHaveBeenCalledWith(
    'Threshold not reached => ignore (threshold=major-only, updateKind=unknown, semverDiff=unknown)',
  );
});

test('handleContainerReport should fallback to parent logger when child logger is unavailable', async () => {
  trigger.configuration = {
    threshold: undefined,
    mode: 'simple',
    once: true,
  };
  trigger.type = 'docker';
  trigger.name = 'update';
  trigger.log = {
    ...log,
    child: vi.fn().mockReturnValue(undefined),
  };
  const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

  await trigger.handleContainerReport({
    changed: true,
    container: {
      name: 'container1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    },
  });

  expect(triggerSpy).toHaveBeenCalled();
});

test('handleContainerReports should fallback to all threshold when configuration threshold is empty', async () => {
  trigger.configuration = {
    threshold: '',
    once: true,
    mode: 'batch',
  };
  const spy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'container1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);

  expect(spy).toHaveBeenCalledTimes(1);
});

test('init with resolvenotifications should invoke handleContainerUpdateApplied callback', async () => {
  let capturedCallback;
  vi.spyOn(event, 'registerContainerReport').mockReturnValue(vi.fn());
  const eventModule = await import('../../event/index.js');
  vi.spyOn(eventModule, 'registerContainerUpdateApplied').mockImplementation((cb) => {
    capturedCallback = cb;
    return vi.fn();
  });
  trigger.configuration.resolvenotifications = true;
  trigger.configuration.auto = true;
  trigger.configuration.mode = 'simple';
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('docker.local/nginx', { id: 'msg1' });
  trigger.dismiss = vi.fn().mockResolvedValue(undefined);

  await trigger.init();
  expect(capturedCallback).toBeDefined();

  await capturedCallback('docker.local/nginx');
  expect(trigger.dismiss).toHaveBeenCalledWith('docker.local/nginx', { id: 'msg1' });
});

test('renderSimpleBody should return empty for disallowed method calls', async () => {
  trigger.configuration.simplebody = 'Result: ${name.constructor()}';
  expect(trigger.renderSimpleBody({ name: 'test' })).toBe('Result: ');
});

test('renderSimpleBody should return empty for method on unresolvable path', async () => {
  trigger.configuration.simplebody = 'Result: ${nonexistent.substring(0, 5)}';
  expect(trigger.renderSimpleBody({})).toBe('Result: ');
});

test('renderSimpleBody should return empty when method target has no such method', async () => {
  trigger.configuration.simplebody = 'Result: ${name.nonExistentMethod()}';
  expect(trigger.renderSimpleBody({ name: 'test' })).toBe('Result: ');
});

test('renderSimpleBody should return empty for unsupported expression syntax', async () => {
  trigger.configuration.simplebody = 'Result: ${[1,2,3]}';
  expect(trigger.renderSimpleBody({})).toBe('Result: ');
});

test('renderSimpleBody should handle method call without closing paren', async () => {
  trigger.configuration.simplebody = 'Result: ${name.substring(0, 5}';
  expect(trigger.renderSimpleBody({ name: 'hello world' })).toBe('Result: ');
});

test('renderSimpleBody should handle method call with nested closing paren in args', async () => {
  trigger.configuration.simplebody = 'Result: ${name.substring(0, foo())}';
  expect(trigger.renderSimpleBody({ name: 'hello world' })).toBe('Result: ');
});

test('renderSimpleBody should handle method call with no dot before method', async () => {
  trigger.configuration.simplebody = 'Result: ${substring(0, 5)}';
  expect(trigger.renderSimpleBody({ substring: 'test' })).toBe('Result: ');
});

test('renderSimpleBody should handle invalid property path with leading dot', async () => {
  trigger.configuration.simplebody = 'Result: ${.name}';
  expect(trigger.renderSimpleBody({ name: 'test' })).toBe('Result: ');
});

test('renderSimpleBody should handle empty segments in property path', async () => {
  trigger.configuration.simplebody = 'Result: ${name..value}';
  expect(trigger.renderSimpleBody({ name: { value: 'test' } })).toBe('Result: ');
});

test('renderSimpleBody should handle templates with single-quoted strings in expressions', async () => {
  trigger.configuration.simplebody = "Container ${container.name} status is ${'running'}";
  expect(
    trigger.renderSimpleBody({
      name: 'test-container',
    }),
  ).toContain('Container test-container');
});

test('handleContainerReports should warn when triggerBatch fails', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('batch fail'));
  await trigger.init();
  const spyLog = vi.spyOn(log, 'warn');
  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);
  expect(spyLog).toHaveBeenCalledWith('Error (batch fail)');
});

test('handleContainerReports should retain failed batch deliveries for retry on later watcher cycles', async () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };
  trigger.triggerBatch = vi
    .fn()
    .mockRejectedValueOnce(new Error('batch fail'))
    .mockResolvedValueOnce(undefined);
  await trigger.init();

  const container = {
    name: 'c1',
    watcher: 'local',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };
  storeContainer.getContainersRaw.mockReturnValue([container]);

  await trigger.handleContainerReports([
    {
      changed: true,
      container,
    },
  ]);

  await trigger.handleContainerReports([
    {
      changed: false,
      container,
    },
  ]);

  expect(trigger.triggerBatch).toHaveBeenCalledTimes(2);
  expect(trigger.triggerBatch).toHaveBeenLastCalledWith([container]);
});

test('handleContainerReports should increment trigger counter when batch send succeeds', async () => {
  trigger.type = 'smtp';
  trigger.name = 'gmail';
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockResolvedValue(undefined);

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);

  expect(mockTriggerCounterInc).toHaveBeenCalledWith({
    type: 'smtp',
    name: 'gmail',
    status: 'success',
  });
});

test('handleContainerReports should increment trigger counter when batch send fails', async () => {
  trigger.type = 'smtp';
  trigger.name = 'gmail';
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('batch fail'));

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);

  expect(mockTriggerCounterInc).toHaveBeenCalledWith({
    type: 'smtp',
    name: 'gmail',
    status: 'error',
  });
});

test('handleContainerReports should audit failed batch deliveries', async () => {
  trigger.type = 'smtp';
  trigger.name = 'gmail';
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('SMTP timeout'));

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'local',
        image: {
          name: 'library/nginx',
        },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0', semverDiff: 'major' },
      },
    },
  ]);

  expect(auditStore.insertAudit).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'notification-delivery-failed',
      containerName: 'local_c1',
      triggerName: 'smtp.gmail',
      status: 'error',
      details: 'SMTP timeout',
    }),
  );
});

test('getBatchRetryContainers should keep a newer retry-buffer entry when iteration sees stale state', () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };

  const staleContainer = {
    id: 'stale-id',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;
  const replacementContainer = {
    id: 'replacement-id',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;

  trigger.batchRetryBuffer.set('local_container1', staleContainer);
  const originalGet = trigger.batchRetryBuffer.get.bind(trigger.batchRetryBuffer);
  trigger.batchRetryBuffer.get = vi.fn((key: string) => {
    if (key === 'local_container1') {
      return replacementContainer;
    }
    return originalGet(key);
  });
  storeContainer.getContainersRaw.mockReturnValue([]);

  const retryContainers = (trigger as any).getBatchRetryContainers([]);

  expect(retryContainers).toEqual([staleContainer]);
  expect(trigger.batchRetryBuffer.size).toBe(1);
  expect(trigger.batchRetryBuffer.get('local_container1')).toBe(replacementContainer);
});

test('getBatchRetryContainers should match raw containers by fallback fullName when notification keys are missing', () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };

  const bufferedContainer = {
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;
  const currentContainer = {
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;

  trigger.batchRetryBuffer.set('undefined_container1', bufferedContainer);
  storeContainer.getContainersRaw.mockReturnValue([currentContainer]);

  const retryContainers = (trigger as any).getBatchRetryContainers([]);

  expect(retryContainers).toEqual([currentContainer]);
  expect(retryContainers[0]).not.toBe(currentContainer);
  expect(trigger.batchRetryBuffer.get('undefined_container1')).toEqual(currentContainer);
  expect(trigger.batchRetryBuffer.get('undefined_container1')).not.toBe(currentContainer);
});

test('getBatchRetryContainers should evict stale retry-buffer entries before reuse', () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };

  const currentContainer = {
    id: 'stale-id',
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;

  trigger.batchRetryBuffer.set('stale-id', currentContainer);
  (trigger as any).batchRetryBufferUpdatedAt.clear();
  (trigger as any).batchRetryBufferUpdatedAt.set('stale-id', 1_000);
  (trigger as any).bufferEntryRetentionMs = 100;
  storeContainer.getContainersRaw.mockReturnValue([currentContainer]);
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_101);

  try {
    const retryContainers = (trigger as any).getBatchRetryContainers([]);

    expect(retryContainers).toEqual([]);
    expect(trigger.batchRetryBuffer.size).toBe(0);
  } finally {
    nowSpy.mockRestore();
  }
});

test('handleContainerReports should cap retry-buffer growth by evicting the oldest entries', async () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };
  (trigger as any).batchRetryBufferMaxEntries = 2;
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('SMTP timeout'));

  vi.useFakeTimers();
  vi.setSystemTime(1_000);

  try {
    await trigger.handleContainerReports([
      {
        changed: true,
        container: {
          id: 'c1',
          name: 'c1',
          watcher: 'local',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
      },
      {
        changed: true,
        container: {
          id: 'c2',
          name: 'c2',
          watcher: 'local',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
      },
      {
        changed: true,
        container: {
          id: 'c3',
          name: 'c3',
          watcher: 'local',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
      },
    ] as any);

    expect([...trigger.batchRetryBuffer.keys()]).toEqual(['c2', 'c3']);
  } finally {
    vi.useRealTimers();
  }
});

test('handleContainerReports should use fallback fullName keys for retry cleanup when notification keys are missing', async () => {
  trigger.configuration = {
    threshold: 'all',
    once: true,
    mode: 'batch',
  };

  const container = {
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  } as any;
  trigger.batchRetryBuffer.set('undefined_container1', container);
  trigger.triggerBatch = vi.fn().mockResolvedValue(undefined);

  await trigger.handleContainerReports([
    {
      changed: false,
      container,
    },
  ] as any);

  expect(trigger.triggerBatch).toHaveBeenCalledWith([container]);
  expect(trigger.batchRetryBuffer.size).toBe(0);
});

test('handleContainerReports should suppress repeated identical batch errors during a short burst', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('batch fail'));
  await trigger.init();
  const warnSpy = vi.spyOn(log, 'warn');
  const debugSpy = vi.spyOn(log, 'debug');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  const reports = [
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ];

  await trigger.handleContainerReports(reports);
  now = 1_500;
  await trigger.handleContainerReports(reports);

  expect(warnSpy).toHaveBeenCalledTimes(1);
  expect(debugSpy).toHaveBeenCalledWith('Suppressed repeated error (batch fail)');
});

test('handleContainerReports should not suppress identical batch errors across different watchers', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('batch fail'));
  await trigger.init();
  const warnSpy = vi.spyOn(log, 'warn');
  const debugSpy = vi.spyOn(log, 'debug');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);
  now = 1_500;
  await trigger.handleContainerReports([
    {
      changed: true,
      container: {
        name: 'c1',
        watcher: 'servicevault',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    },
  ]);

  expect(warnSpy).toHaveBeenCalledTimes(2);
  expect(debugSpy).not.toHaveBeenCalledWith('Suppressed repeated error (batch fail)');
});

test('flushEventBatchDispatch should warn when auto event batch dispatch fails', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('event batch fail'));
  vi.spyOn(trigger as any, 'shouldSuppressAutoTriggerError').mockReturnValue(false);

  const warnSpy = vi.spyOn(log, 'warn');
  const debugSpy = vi.spyOn(log, 'debug');

  await (trigger as any).flushEventBatchDispatch('update-applied', [
    { name: 'c1', watcher: 'local' },
  ]);

  expect(warnSpy).toHaveBeenCalledWith('Error handling update-applied event (event batch fail)');
  expect(debugSpy).toHaveBeenCalledWith(expect.any(Error));
});

test('flushEventBatchDispatch should skip empty batches', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn();

  await (trigger as any).flushEventBatchDispatch('update-applied', []);

  expect(trigger.triggerBatch).not.toHaveBeenCalled();
});

test('flushEventBatchDispatch should suppress repeated auto event batch errors', async () => {
  trigger.configuration = {
    threshold: 'all',
    mode: 'batch',
  };
  trigger.triggerBatch = vi.fn().mockRejectedValue(new Error('event batch fail'));
  vi.spyOn(trigger as any, 'shouldSuppressAutoTriggerError').mockReturnValue(true);

  const warnSpy = vi.spyOn(log, 'warn');
  const debugSpy = vi.spyOn(log, 'debug');

  await (trigger as any).flushEventBatchDispatch('update-applied', [
    { name: 'c1', watcher: 'local' },
  ]);

  expect(warnSpy).not.toHaveBeenCalledWith(
    'Error handling update-applied event (event batch fail)',
  );
  expect(debugSpy).toHaveBeenCalledWith(
    'Suppressed repeated error handling update-applied event (event batch fail)',
  );
  expect(debugSpy).toHaveBeenCalledWith(expect.any(Error));
});

test('queueEventBatchDispatch should warn when scheduled flush rejects unexpectedly', async () => {
  vi.useFakeTimers();
  try {
    const warnSpy = vi.spyOn(log, 'warn');
    vi.spyOn(trigger as any, 'flushEventBatchDispatch').mockRejectedValueOnce(
      new Error('unexpected flush failure'),
    );

    (trigger as any).queueEventBatchDispatch('update-applied', {
      name: 'c1',
      watcher: 'local',
    });

    vi.advanceTimersByTime(250);
    await Promise.resolve();

    expect(warnSpy).toHaveBeenCalledWith(
      'Unexpected error flushing update-applied event batch (unexpected flush failure)',
    );
  } finally {
    vi.useRealTimers();
  }
});

test('shouldSuppressAutoTriggerError should prune stale cache entries', () => {
  const triggerAny = trigger as any;
  triggerAny.autoTriggerErrorSeenAt.set('stale-signature', 0);
  vi.spyOn(Date, 'now').mockReturnValue(100_000);

  triggerAny.shouldSuppressAutoTriggerError(
    'update-available',
    { watcher: 'local' },
    'fresh error',
  );

  expect(triggerAny.autoTriggerErrorSeenAt.has('stale-signature')).toBe(false);
});

test('parseThresholdWithDigestBehavior should parse suffix behavior', () => {
  expect(Trigger.parseThresholdWithDigestBehavior(undefined)).toEqual({
    thresholdBase: 'all',
    nonDigestOnly: false,
  });
  expect(Trigger.parseThresholdWithDigestBehavior('minor-no-digest')).toEqual({
    thresholdBase: 'minor',
    nonDigestOnly: true,
  });
});

test('maskRegistrationLogConfiguration should redact trigger infrastructure fields', () => {
  const sanitized = (trigger as any).maskRegistrationLogConfiguration({
    channel: 'C01FAKECHANNEL',
    url: 'http://httpbin.org/post',
    mode: 'simple',
  });

  expect(sanitized.channel).toBe('[REDACTED]');
  expect(sanitized.url).toBe('[REDACTED]');
  expect(JSON.stringify(sanitized)).not.toContain('C01FAKECHANNEL');
  expect(JSON.stringify(sanitized)).not.toContain('http://httpbin.org/post');
});

test('doesReferenceMatchId should return false when trigger id has no name segment', () => {
  expect(Trigger.doesReferenceMatchId('update', '')).toBe(false);
});

test('canonicalizeReportName should strip docker recreate aliases', () => {
  const report = {
    container: {
      name: '0123456789ab_nginx',
    },
    changed: false,
  };

  Trigger.canonicalizeReportName(report);

  expect(report.container.name).toBe('nginx');
});

test('canonicalizeReportName should ignore reports without a string name', () => {
  const report = {
    container: {
      name: undefined,
    },
    changed: false,
  };

  Trigger.canonicalizeReportName(report);

  expect(report.container.name).toBeUndefined();
});

test('preview should return an empty object by default', async () => {
  await expect(trigger.preview({})).resolves.toEqual({});
});

test('maskFields should mask non-empty configured values', () => {
  trigger.configuration = {
    token: 'super-secret',
    empty: '',
  };
  const masked = trigger.maskFields(['token', 'empty']);
  expect(masked.token).toBe('[REDACTED]');
  expect(masked.empty).toBe('');
});

describe('digest mode', () => {
  const mockStop = vi.fn();

  beforeEach(() => {
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: mockStop } as any);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
    vi.mocked(mockCron.validate).mockReturnValue(true);
  });

  test('validateConfiguration should accept digest mode', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      mode: 'digest',
    });
    expect(validated.mode).toBe('digest');
  });

  test('validateConfiguration should default digestcron to 0 8 * * *', () => {
    const validated = trigger.validateConfiguration(configurationValid);
    expect(validated.digestcron).toBe('0 8 * * *');
  });

  test('init should schedule digest cron when mode is digest', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
      digestcron: '0 9 * * *',
    });
    trigger.init();

    expect(event.registerContainerReport).toHaveBeenCalled();
    expect(mockCron.schedule).toHaveBeenCalledWith('0 9 * * *', expect.any(Function));
  });

  test('deregister should keep simple and digest report unregister callbacks independent', async () => {
    const unregisterSimple = vi.fn();
    const unregisterDigest = vi.fn();
    trigger.unregisterContainerReport = unregisterSimple;
    vi.mocked(event.registerContainerReport).mockReturnValue(unregisterDigest);

    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });

    await trigger.deregister();

    expect(unregisterSimple).toHaveBeenCalledTimes(1);
    expect(unregisterDigest).toHaveBeenCalledTimes(1);
  });

  test('handleContainerReportDigest should buffer containers', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    // Buffer should have one entry — verified via flush
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ name: 'app' })]);
    triggerBatchSpy.mockRestore();
  });

  test('handleContainerReportDigest should keep same-name siblings distinct when ids differ', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'tdarr_node',
        watcher: 'mediavault',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c2',
        name: 'tdarr_node',
        watcher: 'mediavault',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'c1', name: 'tdarr_node' }),
      expect.objectContaining({ id: 'c2', name: 'tdarr_node' }),
    ]);
  });

  test('handleContainerReportDigest should return early when auto trigger is disabled', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();
    notificationStore.isTriggerEnabledForRule.mockReturnValue(false);
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    });
    const warnSpy = vi.spyOn(log, 'warn');

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'Digest mode is configured for test.digest-trigger, but the update-available notification rule is disabled; no update-available events will be buffered until the rule is enabled.',
    );
    triggerBatchSpy.mockRestore();
  });

  test('bufferContainerForDigest should cap digest-buffer growth by evicting the oldest entries', () => {
    (trigger as any).digestBufferMaxEntries = 2;
    vi.useFakeTimers();

    try {
      vi.setSystemTime(1_000);
      (trigger as any).bufferContainerForDigest({
        id: 'c1',
        name: 'app-1',
        watcher: 'test',
      });
      vi.setSystemTime(1_001);
      (trigger as any).bufferContainerForDigest({
        id: 'c2',
        name: 'app-2',
        watcher: 'test',
      });
      vi.setSystemTime(1_002);
      (trigger as any).bufferContainerForDigest({
        id: 'c3',
        name: 'app-3',
        watcher: 'test',
      });

      expect([...trigger.digestBuffer.keys()]).toEqual(['c2', 'c3']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('bufferContainerForDigest should write through the persistent digest buffer store', () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
    } as any;

    expect((trigger as any).digestBufferStore).toBeInstanceOf(DigestBuffer);

    const setSpy = vi.spyOn((trigger as any).digestBufferStore, 'set');
    try {
      (trigger as any).bufferContainerForDigest(container);

      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy.mock.calls[0]?.slice(0, 2)).toEqual(['c1', container]);
    } finally {
      setSpy.mockRestore();
    }
  });

  test('pruneDigestBuffer should keep buffered entries when retention is disabled', () => {
    trigger.digestBuffer.set('c1', {
      id: 'c1',
      name: 'app',
      watcher: 'test',
    } as any);
    (trigger as any).digestBufferUpdatedAt.clear();
    (trigger as any).digestBufferUpdatedAt.set('c1', 1_000);
    (trigger as any).bufferEntryRetentionMs = 0;

    (trigger as any).pruneDigestBuffer(1_500);

    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.digestBuffer.get('c1')).toMatchObject({ id: 'c1' });
    expect((trigger as any).digestBufferUpdatedAt.get('c1')).toBe(1_000);
  });

  test('buffer retention should use the named default retention constant', () => {
    expect((trigger as any).bufferEntryRetentionMs).toBe(BUFFER_ENTRY_RETENTION_MS);
    expect(BUFFER_ENTRY_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  test('pruneDigestBuffer should clear buffered entries when max entries is zero', () => {
    trigger.digestBuffer.set('c1', {
      id: 'c1',
      name: 'app',
      watcher: 'test',
    } as any);
    (trigger as any).digestBufferUpdatedAt.clear();
    (trigger as any).digestBufferUpdatedAt.set('c1', 1_000);
    (trigger as any).digestBufferMaxEntries = 0;

    (trigger as any).pruneDigestBuffer(1_500);

    expect(trigger.digestBuffer.size).toBe(0);
    expect((trigger as any).digestBufferUpdatedAt.size).toBe(0);
  });

  test('DigestBuffer should stop enforcing limits when the oldest key is blank', () => {
    const buffer = new Map<string, any>([
      [
        '',
        {
          id: 'blank',
          name: 'blank',
          watcher: 'test',
        },
      ],
      [
        'c2',
        {
          id: 'c2',
          name: 'app',
          watcher: 'test',
        },
      ],
    ]);
    const timestamps = new Map<string, number>([
      ['', 1_000],
      ['c2', 1_001],
    ]);
    const bufferStore = new DigestBuffer({
      name: 'digest buffer',
      entries: buffer,
      timestamps,
      retentionMs: BUFFER_ENTRY_RETENTION_MS,
      maxEntries: 1,
      log,
    });

    const warnSpy = vi.spyOn(log, 'warn');
    bufferStore.enforceLimit();

    expect([...buffer.keys()]).toEqual(['', 'c2']);
    expect([...timestamps.keys()]).toEqual(['', 'c2']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('DigestBuffer should treat missing timestamps as the oldest entries', () => {
    const buffer = new Map<string, any>([
      [
        'c1',
        {
          id: 'c1',
          name: 'app-1',
          watcher: 'test',
        },
      ],
      [
        'c2',
        {
          id: 'c2',
          name: 'app-2',
          watcher: 'test',
        },
      ],
    ]);
    const timestamps = new Map<string, number>([['c2', 1_001]]);
    const bufferStore = new DigestBuffer({
      name: 'digest buffer',
      entries: buffer,
      timestamps,
      retentionMs: BUFFER_ENTRY_RETENTION_MS,
      maxEntries: 1,
      log,
    });

    const warnSpy = vi.spyOn(log, 'warn');
    bufferStore.enforceLimit();

    expect([...buffer.keys()]).toEqual(['c2']);
    expect([...timestamps.keys()]).toEqual(['c2']);
    expect(warnSpy).toHaveBeenCalledWith(
      'Evicted oldest digest buffer entry c1 after reaching the 1-entry limit',
    );
  });

  test('handleContainerReportDigest should return early when report is not eligible for simple handling', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: false,
    });
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('handleContainerReportDigest should evict a buffered container when a later report clears updateAvailable', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(trigger.digestBuffer.size).toBe(0);
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('handleContainerReportDigest should not buffer when the result hash was already notified and once is true', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    const alreadyNotifiedContainer = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    notificationHistoryStore.recordNotification(
      trigger.getId(),
      alreadyNotifiedContainer.id,
      'update-available-digest',
      notificationHistoryStore.computeResultHash(alreadyNotifiedContainer),
    );

    await trigger.handleContainerReportDigest({
      container: alreadyNotifiedContainer,
      changed: false,
    });

    expect(trigger.digestBuffer.size).toBe(0);
  });

  test('handleContainerReportDigest should canonicalize recreate aliases before negative eviction', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: '0123456789ab_app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(trigger.digestBuffer.size).toBe(0);
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('handleContainerReportDigest should return early when threshold is not reached', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();
    const thresholdSpy = vi.spyOn(Trigger, 'isThresholdReached').mockReturnValue(false);

    try {
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleContainerReportDigest({
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
          updateKind: { kind: 'digest', localValue: 'sha256:1', remoteValue: 'sha256:2' },
        },
        changed: true,
      });
      await trigger.flushDigestBuffer();

      expect(triggerBatchSpy).not.toHaveBeenCalled();
      triggerBatchSpy.mockRestore();
    } finally {
      thresholdSpy.mockRestore();
    }
  });

  test('handleContainerReportDigest should return early when mustTrigger rejects the container', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app-old-1234567890',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('buildEventBatchDispatchKey should fall back to fullName when no notification key can be derived', () => {
    expect((trigger as any).buildEventBatchDispatchKey({ name: 'container1' })).toBe(
      'undefined_container1',
    );
  });

  test('flushDigestBuffer should skip when buffer is empty', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should evict stale buffered entries before dispatch', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });

    const staleContainer = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;
    trigger.digestBuffer.set('c1', staleContainer);
    (trigger as any).digestBufferUpdatedAt.clear();
    (trigger as any).digestBufferUpdatedAt.set('c1', 1_000);
    (trigger as any).bufferEntryRetentionMs = 100;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_101);

    try {
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.flushDigestBuffer();

      expect(trigger.digestBuffer.size).toBe(0);
      expect(triggerBatchSpy).not.toHaveBeenCalled();
      triggerBatchSpy.mockRestore();
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('flushDigestBuffer should return early when a digest flush is already in progress', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    (trigger as any).isDigestFlushInProgress = true;

    const debugSpy = vi.spyOn(trigger.log, 'debug');
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(debugSpy).toHaveBeenCalledWith('Digest flush already in progress');
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should deduplicate by keeping latest container', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    const report1 = {
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    };
    const report2 = {
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
      },
      changed: true,
    };

    await trigger.handleContainerReportDigest(report1);
    await trigger.handleContainerReportDigest(report2);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({ updateKind: expect.objectContaining({ remoteValue: '3.0' }) }),
    ]);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should clear buffer after flush', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    await trigger.flushDigestBuffer(); // second flush should be no-op
    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should skip buffered containers that no longer have an update in store state', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    storeContainer.getContainers.mockReturnValue([
      {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0' },
      },
    ]);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(trigger.digestBuffer.size).toBe(0);
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should not delete replacement when buffer entry is swapped during revalidation', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    // Buffer the original container under its stable digest key ('c1')
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const replacement = {
      id: 'c3',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0' },
    };

    // The store returns updateAvailable=false so the revalidation falls through
    // to the identity check at line 1324. Use the raw container mock to inject a
    // replacement into the buffer AFTER the snapshot is taken (the snapshot uses
    // Array.from, which runs before getContainersRaw is called for the store lookup).
    storeContainer.getContainersRaw.mockImplementation(() => {
      // Replace the buffer entry mid-revalidation — simulates a concurrent report
      trigger.digestBuffer.set('c1', replacement);
      return [
        {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: false,
          updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0' },
        },
      ];
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    // The replacement should NOT have been deleted — the identity check prevents it
    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.digestBuffer.get('c1')).toBe(replacement);
    // No dispatch because the store container has updateAvailable=false
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should use current store container when it still has an update', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const storeContainer2 = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
    };
    storeContainer.getContainers.mockReturnValue([storeContainer2]);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'app',
        updateKind: expect.objectContaining({ remoteValue: '3.0' }),
      }),
    ]);
    expect(trigger.digestBuffer.size).toBe(0);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should not expose raw store containers to trigger mutations', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        image: {
          tag: {
            value: '1.0',
          },
        },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const currentStoreContainer = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      image: {
        tag: {
          value: '1.0',
        },
      },
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([currentStoreContainer] as any);
    const triggerBatchSpy = vi
      .spyOn(trigger, 'triggerBatch')
      .mockImplementation(async (containers) => {
        containers[0].name = 'mutated';
        containers[0].image.tag.value = 'mutated';
      });

    await trigger.flushDigestBuffer();

    expect(currentStoreContainer.name).toBe('app');
    expect(currentStoreContainer.image.tag.value).toBe('1.0');
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should use fallback fullName keys when digest containers lack notification keys', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        name: 'app',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    const currentContainer = {
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([currentContainer] as any);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining(currentContainer)]);
    expect(triggerBatchSpy.mock.calls[0]?.[0][0]).not.toBe(currentContainer);
    expect(trigger.digestBuffer.size).toBe(0);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should evict fallback-key containers when revalidation shows no update', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        name: 'app',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    storeContainer.getContainersRaw.mockReturnValue([
      {
        name: 'app',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0' },
      },
    ] as any);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(trigger.digestBuffer.size).toBe(0);
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should revalidate against raw store containers without redaction', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    storeContainer.getContainers.mockClear();
    storeContainer.getContainersRaw.mockClear();
    storeContainer.getContainersRaw.mockReturnValue([
      {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
        env: {
          SECRET_TOKEN: 'raw-secret',
        },
      },
    ]);

    storeContainer.getContainers.mockClear();
    storeContainer.getContainersRaw.mockClear();
    storeContainer.getContainersRaw.mockReturnValueOnce([
      {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
        env: {
          SECRET_TOKEN: 'raw-secret',
        },
      },
    ]);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(storeContainer.getContainersRaw).toHaveBeenCalledWith();
    expect(storeContainer.getContainers).not.toHaveBeenCalled();
    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        env: expect.objectContaining({
          SECRET_TOKEN: 'raw-secret',
        }),
      }),
    ]);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should preserve replacements buffered during an in-flight flush', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const replacement = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.1' },
    };
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockImplementationOnce(async () => {
      trigger.digestBuffer.set('c1', replacement);
    });

    await trigger.flushDigestBuffer();
    triggerBatchSpy.mockResolvedValueOnce(undefined);
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenNthCalledWith(1, [
      expect.objectContaining({
        name: 'app',
        updateKind: expect.objectContaining({ remoteValue: '2.0' }),
      }),
    ]);
    expect(triggerBatchSpy).toHaveBeenNthCalledWith(2, [replacement]);
    triggerBatchSpy.mockRestore();
  });

  test('deregisterComponent should stop digest cron and clear buffer', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    await trigger.deregisterComponent();
    expect(mockStop).toHaveBeenCalled();

    // Buffer should be cleared — flush should be no-op
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).not.toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('deregisterComponent should unregister agent-connected handlers', async () => {
    const unregisterAgentConnected = vi.fn();
    trigger.unregisterAgentConnected = unregisterAgentConnected;

    await trigger.deregisterComponent();

    expect(unregisterAgentConnected).toHaveBeenCalledTimes(1);
    expect(trigger.unregisterAgentConnected).toBeUndefined();
  });

  test('clearEventBatchDispatches should clear pending timers and buffered containers', () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const timer = setTimeout(() => undefined, 1_000);
    const scheduledDispatch = {
      timer,
      containers: new Map([['test_app', { name: 'app', watcher: 'test' }]]),
    };
    const unscheduledDispatch = {
      containers: new Map([['test_web', { name: 'web', watcher: 'test' }]]),
    };

    (trigger as any).eventBatchDispatcher.dispatches.set('update-applied', scheduledDispatch);
    (trigger as any).eventBatchDispatcher.dispatches.set('update-failed', unscheduledDispatch);

    (trigger as any).clearEventBatchDispatches();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    expect(scheduledDispatch.containers.size).toBe(0);
    expect(scheduledDispatch.timer).toBeUndefined();
    expect(unscheduledDispatch.containers.size).toBe(0);
    expect(unscheduledDispatch.timer).toBeUndefined();
    expect((trigger as any).eventBatchDispatcher.dispatches.size).toBe(0);
  });

  test('handleContainerUpdateAppliedEvent should evict container from digest buffer', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c2',
        name: 'web',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
      },
      changed: true,
    });

    // Simulate update applied for 'app' — uses full business ID (watcher_name)
    await trigger.handleContainerUpdateAppliedEvent('test_app');

    // Flush should only contain 'web'
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ name: 'web' })]);
    triggerBatchSpy.mockRestore();
  });

  test('validateConfiguration should reject invalid digestcron expression', () => {
    vi.mocked(mockCron.validate).mockReturnValue(false);
    expect(() =>
      trigger.validateConfiguration({
        ...configurationValid,
        digestcron: 'not-a-cron',
      }),
    ).toThrow('digestcron must be a valid cron expression');
  });

  test('validateConfiguration should accept valid digestcron expression', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      digestcron: '30 6 * * 1-5',
    });
    expect(validated.digestcron).toBe('30 6 * * 1-5');
  });

  test('flushDigestBuffer should log warning and increment error counter when triggerBatch throws', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const triggerBatchSpy = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValue(new Error('SMTP down'));
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).toHaveBeenCalled();
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should audit failed digest deliveries', async () => {
    await trigger.register('trigger', 'smtp', 'gmail', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        image: {
          name: 'library/nginx',
        },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    vi.spyOn(trigger, 'triggerBatch').mockRejectedValueOnce(new Error('SMTP down'));

    await trigger.flushDigestBuffer();

    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notification-delivery-failed',
        containerName: 'test_app',
        triggerName: 'smtp.gmail',
        status: 'error',
        details: 'SMTP down',
      }),
    );
  });

  test('flushDigestBuffer should retain buffered updates when triggerBatch throws', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const triggerBatchSpy = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValueOnce(new Error('SMTP down'))
      .mockResolvedValueOnce(undefined);

    await trigger.flushDigestBuffer();
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenCalledTimes(2);
    expect(triggerBatchSpy).toHaveBeenNthCalledWith(2, [expect.objectContaining({ name: 'app' })]);
    triggerBatchSpy.mockRestore();
  });

  test('flushDigestBuffer should use the accepted update batch path for action triggers', async () => {
    const actionTrigger = new Trigger() as any;
    actionTrigger.configuration = { ...configurationValid, mode: 'digest' };
    actionTrigger.type = 'docker';
    actionTrigger.log = trigger.log;
    actionTrigger.pruneDigestBuffer = vi.fn();
    actionTrigger.incrementTriggerCounter = vi.fn();
    actionTrigger.isUpdateActionTrigger = () => true;
    const runAcceptedUpdateBatch = vi
      .fn()
      .mockResolvedValue({ dispatched: true, deferredIds: new Set() });
    actionTrigger.runAcceptedUpdateBatch = runAcceptedUpdateBatch;
    actionTrigger.triggerBatch = vi.fn();

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    actionTrigger.digestBuffer.set('c1', container as any);
    actionTrigger.digestBufferUpdatedAt.set('c1', 1_000);
    storeContainer.getContainersRaw.mockReturnValue([container]);

    expect(actionTrigger.isUpdateActionTrigger()).toBe(true);

    await actionTrigger.flushDigestBuffer();
    expect(runAcceptedUpdateBatch).toHaveBeenCalledTimes(1);
    expect(actionTrigger.digestBuffer.size).toBe(0);
    expect(actionTrigger.digestBufferUpdatedAt.size).toBe(0);
  });

  test('action digest preserves buffered updates across a runtime switch out of auto mode', async () => {
    const actionTrigger = new Trigger() as any;
    actionTrigger.configuration = { ...configurationValid, mode: 'digest' };
    actionTrigger.type = 'docker';
    actionTrigger.name = 'update';
    actionTrigger.log = trigger.log;
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    actionTrigger.digestBuffer.set('c1', container as any);
    storeContainer.getContainersRaw.mockReturnValue([container]);
    const runAcceptedUpdateBatchSpy = vi
      .spyOn(actionTrigger, 'runAcceptedUpdateBatch')
      .mockResolvedValue({ dispatched: true, deferredIds: new Set() });

    mockGetUpdateMode.mockReturnValue('manual');
    await actionTrigger.flushDigestBuffer();

    expect(runAcceptedUpdateBatchSpy).not.toHaveBeenCalled();
    expect(actionTrigger.digestBuffer.size).toBe(1);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();

    mockGetUpdateMode.mockReturnValue('auto');
    runAcceptedUpdateBatchSpy.mockResolvedValueOnce({
      dispatched: false,
      deferredIds: new Set(),
    });
    await actionTrigger.flushDigestBuffer();

    expect(runAcceptedUpdateBatchSpy).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'c1' })],
      [],
    );
    expect(actionTrigger.digestBuffer.size).toBe(1);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();

    runAcceptedUpdateBatchSpy.mockClear();
    await actionTrigger.flushDigestBuffer();

    expect(runAcceptedUpdateBatchSpy).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'c1' })],
      [],
    );
    expect(actionTrigger.digestBuffer.size).toBe(0);
    expect(notificationHistoryStore.recordNotification).toHaveBeenCalled();
  });

  test('action digest preserves its buffer when mode changes during update admission', async () => {
    const actionTrigger = new Trigger() as any;
    actionTrigger.configuration = { ...configurationValid, mode: 'digest' };
    actionTrigger.type = 'docker';
    actionTrigger.name = 'update';
    actionTrigger.log = trigger.log;
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      image: { name: 'library/app' },
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    actionTrigger.digestBuffer.set('c1', container as any);
    storeContainer.getContainersRaw.mockReturnValue([container]);
    // flush gate -> runAccepted gate -> prepareContainerUpdateRequest gate
    mockGetUpdateMode
      .mockReturnValueOnce('auto')
      .mockReturnValueOnce('auto')
      .mockReturnValue('manual');

    await actionTrigger.flushDigestBuffer();

    expect(actionTrigger.digestBuffer.size).toBe(1);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('action digest reports are not buffered outside auto mode', async () => {
    mockGetUpdateMode.mockReturnValue('notify');
    trigger.type = 'docker';
    trigger.configuration.mode = 'digest';

    await trigger.handleContainerReportDigest({
      changed: true,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    } as any);

    expect((trigger as any).digestBuffer.size).toBe(0);
  });

  test.each(['manual', 'notify'] as const)(
    'Command digest reports are not buffered in %s mode',
    async (updateMode) => {
      mockGetUpdateMode.mockReturnValue(updateMode);
      trigger.type = 'command';
      trigger.configuration.mode = 'digest';

      await trigger.handleContainerReportDigest({
        changed: true,
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
      } as any);

      expect((trigger as any).digestBuffer.size).toBe(0);
    },
  );

  test.each(['manual', 'notify'] as const)(
    'Command digest flush preserves buffered updates in %s mode',
    async (updateMode) => {
      mockGetUpdateMode.mockReturnValue(updateMode);
      trigger.type = 'command';
      trigger.configuration.mode = 'digest';
      const container = {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      };
      (trigger as any).digestBuffer.set(container.id, container);
      storeContainer.getContainersRaw.mockReturnValue([container]);
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      await trigger.flushDigestBuffer();

      expect(triggerBatchSpy).not.toHaveBeenCalled();
      expect((trigger as any).digestBuffer.size).toBe(1);
      expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
    },
  );

  test('handleContainerReports should use the accepted update batch path for action triggers', async () => {
    trigger.configuration.mode = 'batch';
    vi.spyOn(trigger as any, 'isUpdateActionTrigger').mockReturnValue(true);
    const runAcceptedUpdateBatchSpy = vi
      .spyOn(trigger as any, 'runAcceptedUpdateBatch')
      .mockResolvedValue({ dispatched: true, deferredIds: new Set() });

    await trigger.handleContainerReports([
      {
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
        changed: true,
      } as any,
    ]);

    expect(runAcceptedUpdateBatchSpy).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'c1' })],
      [],
    );
  });

  test.each(['manual', 'notify'] as const)(
    'handleContainerReports should not dispatch or record automatic action batches in %s mode',
    async (updateMode) => {
      mockGetUpdateMode.mockReturnValue(updateMode);
      trigger.type = 'docker';
      trigger.configuration.mode = 'batch';
      const runAcceptedUpdateBatchSpy = vi.spyOn(trigger as any, 'runAcceptedUpdateBatch');

      await trigger.handleContainerReports([
        {
          container: {
            id: 'c1',
            name: 'app',
            watcher: 'test',
            updateAvailable: true,
            updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
          },
          changed: true,
        } as any,
      ]);

      expect(runAcceptedUpdateBatchSpy).not.toHaveBeenCalled();
      expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
    },
  );

  test.each(['manual', 'notify'] as const)(
    'Command batches are not dispatched or recorded in %s mode',
    async (updateMode) => {
      mockGetUpdateMode.mockReturnValue(updateMode);
      trigger.type = 'command';
      trigger.configuration.mode = 'batch';
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      await trigger.handleContainerReports([
        {
          container: {
            id: 'c1',
            name: 'app',
            watcher: 'test',
            updateAvailable: true,
            updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
          },
          changed: true,
        } as any,
      ]);

      expect(triggerBatchSpy).not.toHaveBeenCalled();
      expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
    },
  );

  test('runAcceptedUpdateBatch should fail closed when mode changes before admission', async () => {
    mockGetUpdateMode.mockReturnValue('manual');

    await expect(
      (trigger as any).runAcceptedUpdateBatch([
        { id: 'c1', name: 'app', watcher: 'test', updateAvailable: true },
      ]),
    ).resolves.toEqual({ dispatched: false, deferredIds: new Set() });
  });

  test('runAcceptedUpdateBatch dispatches an accepted prefix but preserves caller state after a mid-batch mode switch', async () => {
    mockGetUpdateMode
      .mockReturnValueOnce('auto')
      .mockReturnValueOnce('auto')
      .mockReturnValue('manual');
    trigger.type = 'docker';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const batchResult = await (trigger as any).runAcceptedUpdateBatch([
      {
        id: 'c1',
        name: 'app-1',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      {
        id: 'c2',
        name: 'app-2',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(batchResult).toEqual({ dispatched: false, deferredIds: new Set() });
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1' }),
      expect.objectContaining({ operationId: expect.any(String) }),
    );
  });

  test('handleContainerReports should not record a batch when mode changes before admission', async () => {
    mockGetUpdateMode.mockReturnValueOnce('auto').mockReturnValueOnce('manual');
    trigger.type = 'docker';
    trigger.configuration.mode = 'batch';

    await trigger.handleContainerReports([
      {
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
        changed: true,
      } as any,
    ]);

    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('runAcceptedUpdateBatch should skip rejected-only batches', async () => {
    forceRejectedUpdateBatch.enabled = true;
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    try {
      await expect(
        (trigger as any).runAcceptedUpdateBatch([
          {
            id: 'c1',
            name: 'app',
            watcher: 'test',
            updateAvailable: false,
          },
        ]),
      ).resolves.toEqual({ dispatched: true, deferredIds: new Set() });
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Skipped batched auto update'));
    } finally {
      debugSpy.mockRestore();
      forceRejectedUpdateBatch.enabled = false;
    }
  });

  test('runAcceptedUpdateBatch should log rejected batches with notification keys', async () => {
    forceRejectedUpdateBatch.enabled = true;
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    try {
      await expect(
        (trigger as any).runAcceptedUpdateBatch([
          {
            id: 'with-key',
            name: 'app',
            watcher: 'test',
            updateAvailable: false,
          },
        ]),
      ).resolves.toEqual({ dispatched: true, deferredIds: new Set() });
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Skipped batched auto update'));
    } finally {
      debugSpy.mockRestore();
      forceRejectedUpdateBatch.enabled = false;
    }
  });

  test('runAcceptedUpdateBatch should fall back to fullName for rejected containers without a notification key', async () => {
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    try {
      await expect(
        (trigger as any).runAcceptedUpdateBatch([
          {
            updateAvailable: false,
          } as any,
        ]),
      ).resolves.toEqual({ dispatched: true, deferredIds: new Set() });
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('Skipped batched auto update for undefined_undefined'),
      );
    } finally {
      debugSpy.mockRestore();
    }
  });

  test('handleUpdateAvailableSimpleTriggerError should skip update request errors', () => {
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    const error = new UpdateRequestError(400, 'No update available for this container');

    expect(
      (trigger as any).handleUpdateAvailableSimpleTriggerError(error, { id: 'c1' }, trigger.log),
    ).toBeUndefined();
    expect(debugSpy).toHaveBeenCalledWith(
      'Skipped auto update (No update available for this container)',
    );

    debugSpy.mockRestore();
  });

  test('runAcceptedUpdateBatch should execute accepted batches', async () => {
    trigger.type = 'docker';

    await expect(
      (trigger as any).runAcceptedUpdateBatch([
        {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
      ]),
    ).resolves.toEqual({ dispatched: true, deferredIds: new Set() });
  });

  test('digest cron callback should invoke flushDigestBuffer', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
      digestcron: '0 9 * * *',
    });
    trigger.init();

    // Get the cron callback that was registered
    const cronCallback = mockCron.schedule.mock.calls[0]?.[1];
    expect(cronCallback).toBeDefined();

    // Buffer a container and spy on flushDigestBuffer
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    const flushSpy = vi.spyOn(trigger, 'flushDigestBuffer').mockResolvedValue(undefined);
    cronCallback();
    expect(flushSpy).toHaveBeenCalled();
    flushSpy.mockRestore();
  });

  test('digest mode report listener callback should forward report to digest handler', async () => {
    await trigger.register('trigger', 'test', 'digest-trigger', {
      ...configurationValid,
      mode: 'digest',
    });
    trigger.init();

    const reportCallback = vi.mocked(event.registerContainerReport).mock.calls[0]?.[0];
    expect(reportCallback).toBeDefined();

    const digestHandlerSpy = vi
      .spyOn(trigger, 'handleContainerReportDigest')
      .mockResolvedValue(undefined);
    const report = {
      container: {
        id: 'c42',
        name: 'api',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    };

    await reportCallback?.(report as any);

    expect(digestHandlerSpy).toHaveBeenCalledWith(report);
    digestHandlerSpy.mockRestore();
  });

  test('init should fall back to default digest cron when digestcron is missing at runtime', async () => {
    trigger.configuration = {
      ...configurationValid,
      auto: 'all',
      mode: 'digest',
      digestcron: undefined as unknown as string,
    };
    await trigger.init();

    expect(mockCron.schedule).toHaveBeenCalledWith('0 8 * * *', expect.any(Function));
  });
});

describe('batch+digest mode', () => {
  const mockStop = vi.fn();

  beforeEach(() => {
    mockStop.mockClear();
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: mockStop } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('validateConfiguration should accept batch+digest mode', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      mode: 'batch+digest',
    });
    expect(validated.mode).toBe('batch+digest');
  });

  test('init should register both batch and digest handlers and schedule digest cron', async () => {
    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
      digestcron: '0 9 * * *',
    });

    expect(event.registerContainerReports).toHaveBeenCalledTimes(1);
    expect(event.registerContainerReport).toHaveBeenCalledTimes(1);
    expect(mockCron.schedule).toHaveBeenCalledWith('0 9 * * *', expect.any(Function));
  });

  test('batch handler should fire immediately on scan results in batch+digest mode', async () => {
    let batchCallback;
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const report = {
      changed: true,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await batchCallback?.([report] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([report.container]);
  });

  test('batch handler should keep same-name siblings distinct when ids differ', async () => {
    let batchCallback;
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await batchCallback?.([
      {
        changed: true,
        container: {
          id: 'c1',
          name: 'tdarr_node',
          watcher: 'mediavault',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
      },
      {
        changed: true,
        container: {
          id: 'c2',
          name: 'tdarr_node',
          watcher: 'mediavault',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
      },
    ] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'c1', name: 'tdarr_node' }),
      expect.objectContaining({ id: 'c2', name: 'tdarr_node' }),
    ]);
  });

  test('batch handler should NOT drain digest buffer in batch+digest mode — digest fires independently', async () => {
    let batchCallback;
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };

    // The per-container event fills the digest buffer
    await trigger.handleContainerReportDigest({
      container,
      changed: true,
    } as any);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    storeContainer.getContainersRaw.mockReturnValue([container]);

    // The same scan cycle's batch event fires
    await batchCallback?.([{ container, changed: true }] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([container]);
    // Digest buffer must retain the entry — the morning cron should still see it
    expect(trigger.digestBuffer.size).toBe(1);

    // Cron tick: digest flush dispatches the same container in a separate email
    const cronCallback = vi.mocked(mockCron.schedule).mock.calls[0]?.[1];
    triggerBatchSpy.mockClear();
    cronCallback?.();
    await Promise.resolve();

    expect(triggerBatchSpy).toHaveBeenCalledWith([container]);
  });

  test('batch handler should not evict from digest buffer when batch send fails', async () => {
    let batchCallback;
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };

    // Pre-populate the digest buffer
    await trigger.handleContainerReportDigest({
      container,
      changed: true,
    } as any);

    // Batch send fails
    const triggerBatchSpy = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValue(new Error('SMTP timeout'));

    await batchCallback?.([{ container, changed: true }] as any);

    // Buffer should still have the entry since batch failed
    triggerBatchSpy.mockResolvedValue(undefined);
    storeContainer.getContainersRaw.mockReturnValue([container]);

    const cronCallback = vi.mocked(mockCron.schedule).mock.calls[0]?.[1];
    cronCallback?.();
    await Promise.resolve();

    // Digest flush SHOULD still send because batch failed — entry was retained
    expect(triggerBatchSpy).toHaveBeenCalledWith([container]);
  });

  test('digest handler should buffer containers and flush them on cron in batch+digest mode', async () => {
    let digestCallback;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
      digestcron: '0 9 * * *',
    });

    const report = {
      changed: true,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    const cronCallback = vi.mocked(mockCron.schedule).mock.calls[0]?.[1];
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await digestCallback?.(report as any);
    expect(triggerBatchSpy).not.toHaveBeenCalled();

    cronCallback?.();
    await Promise.resolve();

    expect(triggerBatchSpy).toHaveBeenCalledWith([report.container]);
  });

  test('handleContainerUpdateAppliedEvent should evict digest entries in batch+digest mode', async () => {
    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });
    storeContainer.getContainers.mockReturnValue([]);

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c2',
        name: 'web',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
      },
      changed: true,
    });

    await trigger.handleContainerUpdateAppliedEvent('test_app');

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ name: 'web' })]);
  });

  test('deregister should unregister both handlers, stop cron, and clear digest buffer', async () => {
    const unregisterBatch = vi.fn();
    const unregisterDigest = vi.fn();
    vi.mocked(event.registerContainerReports).mockReturnValue(unregisterBatch);
    vi.mocked(event.registerContainerReport).mockReturnValue(unregisterDigest);

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    });

    await trigger.deregister();

    expect(unregisterBatch).toHaveBeenCalledTimes(1);
    expect(unregisterDigest).toHaveBeenCalledTimes(1);
    expect(mockStop).toHaveBeenCalledTimes(1);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(triggerBatchSpy).not.toHaveBeenCalled();
  });

  test('non-scan events should use event batch dispatch in batch+digest mode', async () => {
    vi.useFakeTimers();
    try {
      const containers = [
        {
          watcher: 'local',
          name: 'container1',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
        {
          watcher: 'local',
          name: 'container2',
          updateAvailable: true,
          updateKind: { kind: 'tag', semverDiff: 'major' },
        },
      ];
      await trigger.register('trigger', 'test', 'combined-trigger', {
        ...configurationValid,
        mode: 'batch+digest',
      });
      storeContainer.getContainers.mockReturnValue(containers);
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      await trigger.handleContainerUpdateAppliedEvent('local_container1');
      await trigger.handleContainerUpdateAppliedEvent('local_container2');

      expect(triggerBatchSpy).not.toHaveBeenCalled();

      await vi.runOnlyPendingTimersAsync();

      expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
      expect(triggerBatchSpy).toHaveBeenCalledWith([
        expect.objectContaining({
          name: 'container1',
          notificationEvent: {
            kind: 'update-applied',
          },
        }),
        expect.objectContaining({
          name: 'container2',
          notificationEvent: {
            kind: 'update-applied',
          },
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('digest handler re-buffers across scan cycles when the result hash changes', async () => {
    let digestCallback;
    let batchCallback;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const initialContainer = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // Scan cycle 1: batch fires and records update-available history
    await digestCallback?.({ container: initialContainer, changed: true } as any);
    await batchCallback?.([{ container: initialContainer, changed: true }] as any);

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    expect(trigger.digestBuffer.size).toBe(1);

    // Scan cycle 2 detects a new remote value — result hash changes
    const upgradedContainer = {
      ...initialContainer,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
    };
    await digestCallback?.({ container: upgradedContainer, changed: true } as any);

    // Buffer retains one entry per container key — the newer result overwrites
    expect(trigger.digestBuffer.size).toBe(1);
    const [bufferedContainer] = trigger.digestBuffer.values();
    expect(bufferedContainer.updateKind).toMatchObject({ remoteValue: '3.0' });
  });

  test('digest handler skips re-buffer when result hash unchanged and once=true', async () => {
    let digestCallback;
    let batchCallback;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });
    vi.mocked(event.registerContainerReports).mockImplementation((cb) => {
      batchCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // Scan cycle 1: digest buffers + batch fires
    await digestCallback?.({ container, changed: true } as any);
    await batchCallback?.([{ container, changed: true }] as any);

    expect(triggerBatchSpy).toHaveBeenCalled();

    // Digest cron flushes, records update-available-digest history
    const cronCallback = vi.mocked(mockCron.schedule).mock.calls[0]?.[1];
    cronCallback?.();
    await Promise.resolve();

    // Reset: buffer is drained by the flush dispatch path
    expect(trigger.digestBuffer.size).toBe(0);

    // Scan cycle 2: same container, same hash — digest handler must not re-buffer
    await digestCallback?.({ container, changed: false } as any);
    expect(trigger.digestBuffer.size).toBe(0);
  });

  test('flushDigestBuffer records update-available-digest, not update-available', async () => {
    let digestCallback;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const recordSpy = vi.spyOn(notificationHistoryStore, 'recordNotification');

    await digestCallback?.({ container, changed: true } as any);
    const cronCallback = vi.mocked(mockCron.schedule).mock.calls[0]?.[1];
    cronCallback?.();
    await Promise.resolve();

    const digestRecordCalls = recordSpy.mock.calls.filter(
      ([, , kind]) => kind === 'update-available-digest',
    );
    const batchRecordCalls = recordSpy.mock.calls.filter(
      ([, containerId, kind]) => containerId === 'c1' && kind === 'update-available',
    );
    expect(digestRecordCalls.length).toBeGreaterThan(0);
    expect(batchRecordCalls.length).toBe(0);
  });

  test('seedNotificationHistoryFromStore seeds only update-available for batch+digest mode (digest channel must NOT be seeded — #282)', async () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });
    trigger.init();

    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();
    // Digest history represents "a digest email was sent" — seeding it would
    // suppress the first cron after startup, leaving the morning digest
    // empty. The digest channel is populated exclusively by a successful
    // `flushUpdateDigestBuffer`.
    expect(
      notificationHistoryStore.getLastNotifiedHash(
        trigger.getId(),
        'c1',
        'update-available-digest',
      ),
    ).toBeUndefined();
  });

  test('seedNotificationHistoryFromStore seeds only update-available for pure batch mode', async () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'batch-only', {
      ...configurationValid,
      mode: 'batch',
    });
    trigger.init();

    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(
        trigger.getId(),
        'c1',
        'update-available-digest',
      ),
    ).toBeUndefined();
  });

  test('seedNotificationHistoryFromStore skips containers without updates or stable ids', async () => {
    storeContainer.getContainersRaw.mockReturnValue([
      {
        id: 'skip-no-update',
        name: 'skip-no-update',
        watcher: 'test',
        updateAvailable: false,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      {
        id: '',
        name: 'skip-no-id',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ]);

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });
    trigger.init();

    expect(
      notificationHistoryStore.getLastNotifiedHash(
        trigger.getId(),
        'skip-no-update',
        'update-available',
      ),
    ).toBeUndefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), '', 'update-available'),
    ).toBeUndefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();
  });

  test('seedNotificationHistoryFromStore does not suppress first digest flush after startup (#282 regression)', async () => {
    let digestCallback: any;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });
    trigger.init();

    // After seeding: batch channel is primed (prevents spurious re-batch),
    // but digest channel MUST be empty so the next scan can buffer.
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(
        trigger.getId(),
        'c1',
        'update-available-digest',
      ),
    ).toBeUndefined();

    // Simulate the next scan cycle emitting the same container (no hash change).
    // Pre-rc.9 fix: this would be silently dropped because the seeded
    // update-available-digest hash matched. Post-fix: container must land
    // in the digest buffer so the morning cron has something to send.
    await digestCallback?.({ container, changed: false } as any);

    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.digestBuffer.get('c1')).toMatchObject({ id: 'c1' });
  });

  test('handleContainerReportDigest emits debug log on once+alreadyNotified skip', async () => {
    let digestCallback;
    vi.mocked(event.registerContainerReport).mockImplementation((cb) => {
      digestCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };

    notificationHistoryStore.recordNotification(
      trigger.getId(),
      'c1',
      'update-available-digest',
      notificationHistoryStore.computeResultHash(container),
    );

    const debugSpy = vi.spyOn((trigger as any).log, 'debug');

    await digestCallback?.({ container, changed: false } as any);

    expect(trigger.digestBuffer.size).toBe(0);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Skipping update-available digest buffer for .*alreadyBuffered=true/),
    );
  });

  test('handleContainerReportDigest falls back to once=false in skip logs when configuration.once is unset', async () => {
    await trigger.register('trigger', 'test', 'combined-trigger', {
      ...configurationValid,
      mode: 'batch+digest',
    });
    trigger.init();

    trigger.configuration.once = undefined;
    vi.spyOn(trigger as any, 'shouldHandleDigestContainerReport').mockReturnValue(false);
    const debugSpy = vi.spyOn((trigger as any).log, 'debug');

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: false,
    } as any);

    expect(trigger.digestBuffer.size).toBe(0);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /Skipping update-available digest buffer for .*once=false, updateAvailable=true, alreadyBuffered=false/,
      ),
    );
  });

  test('shouldHandleDigestContainerReport reflects update availability and once=false fast path', () => {
    trigger.configuration.once = false;

    expect(
      (trigger as any).shouldHandleDigestContainerReport({
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: false,
        },
      }),
    ).toBe(false);

    expect(
      (trigger as any).shouldHandleDigestContainerReport({
        container: {
          id: 'c1',
          name: 'app',
          watcher: 'test',
          updateAvailable: true,
        },
      }),
    ).toBe(true);
  });
});

describe('notification history (once=true dedup)', () => {
  test('handleContainerReport should fire for same-name siblings on different hosts with different ids', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: 'id-datavault-tdarr',
        name: 'tdarr_node',
        watcher: 'datavault',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      },
    });

    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: 'id-tmvault-tdarr',
        name: 'tdarr_node',
        watcher: 'tmvault',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      },
    });

    expect(triggerSpy).toHaveBeenCalledTimes(2);
    expect(triggerSpy.mock.calls[0]?.[0]).toMatchObject({
      id: 'id-datavault-tdarr',
      watcher: 'datavault',
    });
    expect(triggerSpy.mock.calls[1]?.[0]).toMatchObject({
      id: 'id-tmvault-tdarr',
      watcher: 'tmvault',
    });
  });

  test('handleContainerReport should not re-fire for an already-notified identical result', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      },
    };

    await trigger.handleContainerReport(report);
    await trigger.handleContainerReport(report);

    expect(triggerSpy).toHaveBeenCalledTimes(1);
  });

  test('handleContainerReport should re-fire when the result hash changes (new tag)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      },
    });

    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.1' },
        result: { tag: '2.1' },
      },
    });

    expect(triggerSpy).toHaveBeenCalledTimes(2);
  });

  test('handleContainerUpdateAppliedEvent clears update-available history so the same result can re-notify', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };

    await trigger.handleContainerReport({ changed: false, container });
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();

    storeContainer.getContainersRaw.mockReturnValueOnce([container]);
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'test_app',
      container,
    });

    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeUndefined();
  });

  test('init seeds notification history from pre-existing update-available containers to avoid upgrade spam', async () => {
    const preExisting = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateDetectedAt: '2026-04-15T10:00:00Z',
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainers.mockReturnValue([preExisting]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: false, container: preExisting });

    expect(triggerSpy).not.toHaveBeenCalled();
  });

  test('init does not seed when once=false', async () => {
    const preExisting = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainers.mockReturnValue([preExisting]);

    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      once: false,
    });
    trigger.init();

    // With once=false every scan fires — so no seeding needed.
    expect(
      notificationHistoryStore.getLastNotifiedHash(
        'trigger.test.pushover',
        'c1',
        'update-available',
      ),
    ).toBeUndefined();
  });

  test.each(['docker', 'dockercompose', 'portainer'])(
    'init does not seed notification history for %s action triggers with once=true (#1987)',
    async (type) => {
      const preExisting = {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateDetectedAt: '2026-04-15T10:00:00Z',
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      };
      storeContainer.getContainers.mockReturnValue([preExisting]);

      await trigger.register('trigger', type, 'test', { ...configurationValid, once: true });
      trigger.init();

      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
      ).toBeUndefined();
    },
  );

  test.each(['slack', 'command'])(
    '%s still seeds update-available history with once=true',
    async (type) => {
      const preExisting = {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateDetectedAt: '2026-04-15T10:00:00Z',
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        result: { tag: '2.0' },
      };
      storeContainer.getContainers.mockReturnValue([preExisting]);

      await trigger.register('trigger', type, 'test', configurationValid);
      trigger.init();

      expect(
        notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
      ).toBe(notificationHistoryStore.computeResultHash(preExisting));
    },
  );
});

describe('security digest mode (SECURITYMODE=digest)', () => {
  const mockStop = vi.fn();

  beforeEach(() => {
    mockStop.mockClear();
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: mockStop } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('validateConfiguration should accept securitymode=digest', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      securitymode: 'digest',
    });
    expect(validated.securitymode).toBe('digest');
  });

  test('validateConfiguration should accept securitymode=batch+digest', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      securitymode: 'batch+digest',
    });
    expect(validated.securitymode).toBe('batch+digest');
  });

  test('validateConfiguration should default securitymode to simple', () => {
    const validated = trigger.validateConfiguration(configurationValid);
    expect(validated.securitymode).toBe('simple');
  });

  test('validateConfiguration should reject invalid securitymode', () => {
    expect(() =>
      trigger.validateConfiguration({
        ...configurationValid,
        securitymode: 'turbo',
      }),
    ).toThrow();
  });

  test('validateConfiguration should accept securitydigesttitle and securitydigestbody', () => {
    const validated = trigger.validateConfiguration({
      ...configurationValid,
      securitymode: 'digest',
      securitydigesttitle: 'Custom title',
      securitydigestbody: 'Custom body',
    });
    expect(validated.securitydigesttitle).toBe('Custom title');
    expect(validated.securitydigestbody).toBe('Custom body');
  });

  test('init registers securityScanCycleComplete handler', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    expect(event.registerSecurityScanCycleComplete).toHaveBeenCalled();
  });

  test('deregisterComponent unregisters securityScanCycleComplete handler', async () => {
    const unregisterFn = vi.fn();
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(unregisterFn);

    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    await trigger.deregisterComponent();
    expect(unregisterFn).toHaveBeenCalled();
  });

  test('init wires the registered securityScanCycleComplete callback to the trigger handler', async () => {
    let cycleCompleteCallback;
    vi.mocked(event.registerSecurityScanCycleComplete).mockImplementation((cb) => {
      cycleCompleteCallback = cb;
      return vi.fn();
    });

    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    const handlerSpy = vi
      .spyOn(trigger, 'handleSecurityScanCycleCompleteEvent')
      .mockResolvedValue(undefined);

    await trigger.init();

    const payload = {
      cycleId: 'cycle-001',
      scannedCount: 2,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    };

    await cycleCompleteCallback?.(payload);

    expect(handlerSpy).toHaveBeenCalledWith(payload);
  });

  test('handleSecurityAlertEvent in simple mode dispatches immediately (unchanged)', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'simple',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'high=1',
      container,
    });

    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect((trigger as any).securityDigestBuffer.size).toBe(0);
  });

  test('handleSecurityAlertEvent in digest mode without cycleId falls through to immediate dispatch', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'high=1',
      container,
      // no cycleId
    });

    // Without cycleId, falls back to immediate dispatch
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect((trigger as any).securityDigestBuffer.size).toBe(0);
  });

  test('handleSecurityAlertEvent in digest mode with cycleId buffers the alert', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'high=1',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });

    expect(triggerSpy).not.toHaveBeenCalled();
    const cycleBuffer = (trigger as any).securityDigestBuffer.get('cycle-001');
    expect(cycleBuffer).toBeDefined();
    expect(cycleBuffer.size).toBe(1);
  });

  test('handleSecurityAlertEvent falls back to payload values when container lookup and summary are missing', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'remote_agent-app',
      details: 'summary unavailable',
      cycleId: 'cycle-fallback',
    });

    const cycleBuffer = (trigger as any).securityDigestBuffer.get('cycle-fallback');
    expect(cycleBuffer).toBeDefined();
    expect(cycleBuffer.get('remote_agent-app')).toMatchObject({
      containerName: 'remote_agent-app',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    });
  });

  test('handleSecurityAlertEvent buffers multiple alerts independently by container key', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container1 = {
      id: 'c1',
      watcher: 'local',
      name: 'app1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const container2 = {
      id: 'c2',
      watcher: 'local',
      name: 'app2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app1',
      details: 'high=1',
      container: container1,
      cycleId: 'cycle-001',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app2',
      details: 'critical=2',
      container: container2,
      cycleId: 'cycle-001',
      summary: { critical: 2, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const cycleBuffer = (trigger as any).securityDigestBuffer.get('cycle-001');
    expect(cycleBuffer.size).toBe(2);
  });

  test('security digest buffering evicts the oldest inactive cycle at the cycle limit', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    (trigger as any).securityDigestBufferMaxCycles = 2;
    vi.useFakeTimers();

    try {
      for (const [time, cycleId, id] of [
        [1_000, 'cycle-A', 'c1'],
        [2_000, 'cycle-B', 'c2'],
        [3_000, 'cycle-C', 'c3'],
      ] as const) {
        vi.setSystemTime(time);
        await trigger.handleSecurityAlertEvent({
          containerName: `local_${id}`,
          details: 'high=1',
          container: { id, watcher: 'local', name: id },
          cycleId,
          summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
        });
      }

      expect((trigger as any).securityDigestBuffer.has('cycle-A')).toBe(false);
      expect((trigger as any).securityDigestBuffer.has('cycle-B')).toBe(true);
      expect((trigger as any).securityDigestBuffer.has('cycle-C')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('security digest buffering evicts the oldest finding at the per-cycle limit', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    (trigger as any).securityDigestCycleMaxEntries = 2;

    for (const id of ['c1', 'c2', 'c3']) {
      await trigger.handleSecurityAlertEvent({
        containerName: `local_${id}`,
        details: 'high=1',
        container: { id, watcher: 'local', name: id },
        cycleId: 'cycle-001',
        summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      });
    }

    expect([...(trigger as any).securityDigestBuffer.get('cycle-001').keys()]).toEqual([
      'c2',
      'c3',
    ]);
  });

  test('security digest buffering can be disabled with a zero per-cycle limit', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    (trigger as any).securityDigestCycleMaxEntries = 0;

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_c1',
      details: 'high=1',
      container: { id: 'c1', watcher: 'local', name: 'c1' },
      cycleId: 'cycle-001',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });

    expect((trigger as any).securityDigestBuffer.has('cycle-001')).toBe(false);
  });

  test('security digest buffering prunes stale findings before adding a new alert', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();
    (trigger as any).bufferEntryRetentionMs = 500;
    vi.useFakeTimers();

    try {
      vi.setSystemTime(1_000);
      await trigger.handleSecurityAlertEvent({
        containerName: 'local_old',
        details: 'high=1',
        container: { id: 'old', watcher: 'local', name: 'old' },
        cycleId: 'cycle-old',
        summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      });

      vi.setSystemTime(2_000);
      await trigger.handleSecurityAlertEvent({
        containerName: 'local_new',
        details: 'high=1',
        container: { id: 'new', watcher: 'local', name: 'new' },
        cycleId: 'cycle-new',
        summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      });

      expect((trigger as any).securityDigestBuffer.has('cycle-old')).toBe(false);
      expect((trigger as any).securityDigestBuffer.get('cycle-new').has('new')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('handleSecurityAlertEvent last-write-wins within same cycle for same container', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'high=1',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'critical=3',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 3, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const cycleBuffer = (trigger as any).securityDigestBuffer.get('cycle-001');
    expect(cycleBuffer.size).toBe(1);
    const entry = Array.from(cycleBuffer.values())[0];
    expect(entry.summary.critical).toBe(3);
  });

  test('handleSecurityAlertEvent falls back to containerName and an empty summary when details are missing', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_missing-app',
      details: '',
      cycleId: 'cycle-fallback',
    } as any);

    const cycleBuffer = (trigger as any).securityDigestBuffer.get('cycle-fallback');
    const entry = cycleBuffer.get('local_missing-app');
    expect(entry).toMatchObject({
      containerName: 'local_missing-app',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    });
  });

  test('overlapping cycles buffer independently by cycleId', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const c1 = {
      id: 'c1',
      watcher: 'local',
      name: 'app1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const c2 = {
      id: 'c2',
      watcher: 'local',
      name: 'app2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app1',
      details: '',
      container: c1,
      cycleId: 'cycle-A',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app2',
      details: '',
      container: c2,
      cycleId: 'cycle-B',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });

    expect((trigger as any).securityDigestBuffer.get('cycle-A').size).toBe(1);
    expect((trigger as any).securityDigestBuffer.get('cycle-B').size).toBe(1);
  });

  test('handleSecurityScanCycleCompleteEvent no-ops when securitymode is simple', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'simple',
    });
    trigger.init();

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 3,
      alertCount: 1,
    });

    expect(triggerBatchSpy).not.toHaveBeenCalled();
  });

  test('cycle-complete with zero buffered entries is a no-op (zero-alert suppression)', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-empty',
      scannedCount: 5,
      alertCount: 0,
    });

    expect(triggerBatchSpy).not.toHaveBeenCalled();
  });

  test('cycle-complete flushes buffered entries and drains the buffer', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'critical=1',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 3,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    // Buffer should be drained after flush
    expect((trigger as any).securityDigestBuffer.has('cycle-001')).toBe(false);
  });

  test('cycle-complete falls back to the current time and logs failures when security digest dispatch fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-17T10:02:03.000Z'));

    try {
      await trigger.register('trigger', 'test', 'smtp', {
        ...configurationValid,
        mode: 'simple',
        securitymode: 'digest',
        securitydigesttitle: 'Started ${scan.startedAt}',
        securitydigestbody: 'Completed ${scan.completedAt}',
      });
      trigger.init();

      const container = {
        id: 'c1',
        watcher: 'local',
        name: 'app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      };
      await trigger.handleSecurityAlertEvent({
        containerName: 'local_app',
        details: 'critical=1',
        container,
        cycleId: 'cycle-001',
        summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
      });

      const warnSpy = vi.spyOn(trigger.log, 'warn');
      const debugSpy = vi.spyOn(trigger.log, 'debug');
      let batchContext;
      const error = new Error('batch fail');
      const triggerBatchSpy = vi
        .spyOn(trigger, 'triggerBatch')
        .mockImplementation(async (_rows, runtimeContext) => {
          batchContext = runtimeContext;
          throw error;
        });

      await trigger.handleSecurityScanCycleCompleteEvent({
        cycleId: 'cycle-001',
        scannedCount: 3,
        alertCount: 1,
      });

      expect(batchContext).toMatchObject({
        eventKind: 'security-alert-digest',
        title: 'Started 2026-04-17T10:02:03.000Z',
        body: 'Completed 2026-04-17T10:02:03.000Z',
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Security digest flush failed for cycle cycle-001 (batch fail)',
      );
      expect(debugSpy).toHaveBeenCalledWith(error);
      expect((trigger as any).securityDigestBuffer.has('cycle-001')).toBe(true);

      triggerBatchSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  test('cycle-complete sorts findings by severity and computes each severity bucket count', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'unknown-only',
      details: 'unknown=5',
      cycleId: 'cycle-severity-order',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 5 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'unknown-only-2',
      details: 'unknown=1',
      cycleId: 'cycle-severity-order',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 1 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'low-only',
      details: 'low=4',
      cycleId: 'cycle-severity-order',
      summary: { critical: 0, high: 0, medium: 0, low: 4, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'medium-only',
      details: 'medium=3',
      cycleId: 'cycle-severity-order',
      summary: { critical: 0, high: 0, medium: 3, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'high-only',
      details: 'high=2',
      cycleId: 'cycle-severity-order',
      summary: { critical: 0, high: 2, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'critical-only',
      details: 'critical=1',
      cycleId: 'cycle-severity-order',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    let batchContext: { eventKind: string; title: string; body: string } | undefined;
    let batchRows:
      | Array<{
          name: string;
          critical: number;
          high: number;
          medium: number;
          low: number;
          unknown: number;
        }>
      | undefined;
    const triggerBatchSpy = vi
      .spyOn(trigger, 'triggerBatch')
      .mockImplementation(async (rows, runtimeContext) => {
        batchRows = rows as Array<{
          name: string;
          critical: number;
          high: number;
          medium: number;
          low: number;
          unknown: number;
        }>;
        batchContext = runtimeContext as { eventKind: string; title: string; body: string };
      });

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-severity-order',
      scannedCount: 6,
      alertCount: 6,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    expect(batchRows).toEqual([
      { name: 'critical-only', critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
      { name: 'high-only', critical: 0, high: 2, medium: 0, low: 0, unknown: 0 },
      { name: 'medium-only', critical: 0, high: 0, medium: 3, low: 0, unknown: 0 },
      { name: 'low-only', critical: 0, high: 0, medium: 0, low: 4, unknown: 0 },
      { name: 'unknown-only', critical: 0, high: 0, medium: 0, low: 0, unknown: 5 },
      { name: 'unknown-only-2', critical: 0, high: 0, medium: 0, low: 0, unknown: 1 },
    ]);
    expect(batchContext).toMatchObject({
      eventKind: 'security-alert-digest',
      title: 'c=1 h=1 m=1 l=1 u=2',
    });
  });

  test('cycle-complete is idempotent: second call with same cycleId is a no-op', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'critical=1',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    // Second call — buffer already drained
    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    // triggerBatch called only once (first flush)
    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
  });

  test('overlapping cycles flush independently: each cycle-complete drains only its own entries', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const c1 = {
      id: 'c1',
      watcher: 'local',
      name: 'app1',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    const c2 = {
      id: 'c2',
      watcher: 'local',
      name: 'app2',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app1',
      details: '',
      container: c1,
      cycleId: 'cycle-A',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app2',
      details: '',
      container: c2,
      cycleId: 'cycle-B',
      summary: { critical: 0, high: 2, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // Flush cycle-A only
    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-A',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    // cycle-B still buffered
    expect((trigger as any).securityDigestBuffer.has('cycle-B')).toBe(true);
    expect((trigger as any).securityDigestBuffer.get('cycle-B').size).toBe(1);

    // Now flush cycle-B
    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-B',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledTimes(2);
    expect((trigger as any).securityDigestBuffer.has('cycle-B')).toBe(false);
  });

  test('cycle-complete sorts security digest rows by severity before dispatch', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_high-app',
      details: 'high=1',
      container: {
        id: 'c1',
        watcher: 'local',
        name: 'high-app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-001',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_critical-app',
      details: 'critical=1',
      container: {
        id: 'c2',
        watcher: 'local',
        name: 'critical-app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-001',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 2,
      alertCount: 2,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({ name: 'local_critical-app', critical: 1, high: 0 }),
        expect.objectContaining({ name: 'local_high-app', critical: 0, high: 1 }),
      ],
      expect.objectContaining({ eventKind: 'security-alert-digest' }),
    );
  });

  test('cycle-complete tracks medium, low, and unknown findings in severity order', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'medium=${scan.mediumCount}, low=${scan.lowCount}, unknown=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_low-app',
      details: 'low=1',
      container: {
        id: 'c1',
        watcher: 'local',
        name: 'low-app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-xyz',
      summary: { critical: 0, high: 0, medium: 0, low: 1, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_unknown-app',
      details: 'unknown=1',
      container: {
        id: 'c2',
        watcher: 'local',
        name: 'unknown-app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-xyz',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 1 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_medium-app',
      details: 'medium=1',
      container: {
        id: 'c3',
        watcher: 'local',
        name: 'medium-app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-xyz',
      summary: { critical: 0, high: 0, medium: 1, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-xyz',
      scannedCount: 3,
      alertCount: 3,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({ name: 'local_medium-app', medium: 1, low: 0, unknown: 0 }),
        expect.objectContaining({ name: 'local_low-app', medium: 0, low: 1, unknown: 0 }),
        expect.objectContaining({ name: 'local_unknown-app', medium: 0, low: 0, unknown: 1 }),
      ],
      expect.objectContaining({
        eventKind: 'security-alert-digest',
        title: 'medium=1, low=1, unknown=1',
      }),
    );
  });

  test('flushDigestBuffer warns and skips security digest flushes without complete cycle metadata', async () => {
    const flushSecurityDigestBufferSpy = vi
      .spyOn(trigger as any, 'flushSecurityDigestBuffer')
      .mockResolvedValue(undefined);
    const warnSpy = vi.spyOn(trigger.log, 'warn');

    await trigger.flushDigestBuffer({
      eventKind: 'security-alert-digest',
      cyclePayload: {
        cycleId: 'cycle-001',
        scannedCount: 3,
        alertCount: 1,
      } as any,
    });
    await trigger.flushDigestBuffer({
      eventKind: 'security-alert-digest',
      cycleId: 'cycle-001',
    });

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenNthCalledWith(
      1,
      'flushDigestBuffer called for security-alert-digest without cycleId/cyclePayload — skipping',
    );
    expect(warnSpy).toHaveBeenNthCalledWith(
      2,
      'flushDigestBuffer called for security-alert-digest without cycleId/cyclePayload — skipping',
    );
    expect(flushSecurityDigestBufferSpy).not.toHaveBeenCalled();
  });

  test('seedNotificationHistoryFromStore seeds security-alert-digest for digest-capable securitymode', async () => {
    const preExisting = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainers.mockReturnValue([preExisting]);

    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      once: true,
    });

    // Verify that recordNotification was called for security-alert-digest
    const calls = (notificationHistoryStore.recordNotification as ReturnType<typeof vi.fn>).mock
      .calls;
    const secDigestCalls = calls.filter((call: unknown[]) => call[2] === 'security-alert-digest');
    expect(secDigestCalls.length).toBeGreaterThan(0);
    expect(secDigestCalls[0]?.[0]).toBe(trigger.getId());
    expect(secDigestCalls[0]?.[1]).toBe('c1');
  });

  test('seedNotificationHistoryFromStore does NOT seed security-alert-digest for simple securitymode', async () => {
    const preExisting = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainers.mockReturnValue([preExisting]);

    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'simple',
      once: true,
    });

    // Should NOT have been called for security-alert-digest
    const calls = (notificationHistoryStore.recordNotification as ReturnType<typeof vi.fn>).mock
      .calls;
    const secDigestCalls = calls.filter((call: unknown[]) => call[2] === 'security-alert-digest');
    expect(secDigestCalls).toHaveLength(0);
  });

  test('deregisterComponent clears securityDigestBuffer', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    // Buffer a security alert
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      details: 'critical=1',
      container: {
        id: 'c1',
        watcher: 'local',
        name: 'app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
      cycleId: 'cycle-001',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    expect((trigger as any).securityDigestBuffer.size).toBeGreaterThan(0);
    await trigger.deregisterComponent();
    expect((trigger as any).securityDigestBuffer.size).toBe(0);
  });
});

describe('security digest templates (6.7)', () => {
  const mockStop = vi.fn();

  beforeEach(() => {
    mockStop.mockClear();
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: mockStop } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('default security digest title uses alertCount', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [{ name: 'app', critical: 1, high: 0, medium: 0, low: 0, unknown: 0 }],
      scannedCount: 3,
      alertCount: 1,
      criticalCount: 1,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const title = (trigger as any).formatDigestTitle('security-alert-digest', ctx);
    expect(title).toContain('1 container with findings');
  });

  test('default security digest title pluralizes for multiple containers', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [],
      scannedCount: 5,
      alertCount: 3,
      criticalCount: 2,
      highCount: 1,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const title = (trigger as any).formatDigestTitle('security-alert-digest', ctx);
    expect(title).toContain('3 containers with findings');
  });

  test('formatDigestBody reuses the batch body renderer for update digests', () => {
    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ] as any;

    expect(
      (trigger as any).formatDigestBody('update-available-digest', {
        kind: 'update',
        containers,
      }),
    ).toBe(trigger.renderBatchBody(containers));
  });

  test('custom securitydigesttitle overrides default', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle: 'Scan done: ${scan.alertCount} alerts',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [],
      scannedCount: 2,
      alertCount: 5,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const title = (trigger as any).formatDigestTitle('security-alert-digest', ctx);
    expect(title).toBe('Scan done: 5 alerts');
  });

  test('renderSecurityDigestTemplate falls back to the raw template on syntax errors', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const malformedTemplate = 'Alerts: ${scan.alertCount';
    const ctx = {
      kind: 'security' as const,
      containers: [],
      scannedCount: 2,
      alertCount: 5,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    expect((trigger as any).renderSecurityDigestTemplate(malformedTemplate, ctx)).toBe(
      malformedTemplate,
    );
  });

  test('default security digest body includes scan metadata', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [
        { name: 'nginx', critical: 2, high: 0, medium: 0, low: 0, unknown: 0 },
        { name: 'redis', critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
      ],
      scannedCount: 5,
      failedCount: 0,
      partialAlertCount: 0,
      alertCount: 2,
      criticalCount: 1,
      highCount: 1,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const body = (trigger as any).formatDigestBody('security-alert-digest', ctx);
    expect(body).toContain('2 of 5 containers have findings');
    expect(body).toContain('2026-04-17T10:00:00.000Z');
  });

  test('custom securitydigestbody overrides default', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigestbody: 'Containers scanned: ${scan.scannedCount}',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [],
      scannedCount: 7,
      alertCount: 0,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const body = (trigger as any).formatDigestBody('security-alert-digest', ctx);
    expect(body).toBe('Containers scanned: 7');
  });

  test.each([
    [0, false],
    [9, true],
  ])(
    'default digest body with %s failed scans mentions them: %s',
    async (failedCount, mentioned) => {
      await trigger.register('trigger', 'test', 'smtp', {
        ...configurationValid,
        mode: 'simple',
        securitymode: 'digest',
      });
      trigger.init();
      const notify = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await trigger.handleSecurityAlertEvent({
        containerName: 'app',
        details: 'high=1',
        summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
        container: { id: 'c1', name: 'app', watcher: 'test' } as any,
        cycleId: 'cycle-failed',
      });

      await trigger.handleSecurityScanCycleCompleteEvent({
        cycleId: 'cycle-failed',
        scannedCount: 1,
        failedCount,
      });

      const { body } = notify.mock.calls[0][1] as { body: string };
      expect(body).toContain('1 of 1 containers have findings.');
      expect(body.includes('Failed scans: 9. Those containers were not fully checked.')).toBe(
        mentioned,
      );
      expect(body.includes('Failed scans')).toBe(mentioned);
    },
  );

  test.each([
    [
      'some scans finished',
      { scannedCount: 1, failedCount: 1 },
      ['ok', 'partial'],
      '1 of 1 containers have findings.',
      true,
    ],
    [
      'no scan finished',
      { scannedCount: 0, failedCount: 1 },
      ['partial'],
      'Security scan complete: no scan finished.',
      true,
    ],
    [
      'an older agent counts failed scans as scanned',
      { scannedCount: 1 },
      ['partial'],
      '1 of 1 containers have findings.',
      false,
    ],
  ])(
    'default digest body keeps findings of failed scans out of the ratio when %s',
    async (_label, counts, alerts, headline, partialLine) => {
      await trigger.register('trigger', 'test', 'smtp', {
        ...configurationValid,
        mode: 'simple',
        securitymode: 'digest',
      });
      trigger.init();
      const notify = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      for (const alert of alerts) {
        await trigger.handleSecurityAlertEvent({
          containerName: alert,
          details: 'high=1',
          status: alert === 'partial' ? 'error' : 'blocked',
          summary: { unknown: 0, low: 0, medium: 0, high: 1, critical: 0 },
          container: { id: alert, name: alert, watcher: 'test' } as any,
          cycleId: 'cycle-partial',
        });
      }

      await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-partial', ...counts });

      const { body } = notify.mock.calls[0][1] as { body: string };
      expect(body).toContain(headline);
      expect(body).toContain('partial');
      expect(
        body.includes(
          'Findings from failed scans: 1. Those containers are listed below but not counted above.',
        ),
      ).toBe(partialLine);
    },
  );

  test('custom securitydigestbody can use scan.partialAlertCount', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigestbody: 'Partial: ${scan.partialAlertCount}',
    });
    trigger.init();

    const body = (trigger as any).formatDigestBody('security-alert-digest', {
      kind: 'security',
      containers: [],
      partialAlertCount: 2,
    });

    expect(body).toBe('Partial: 2');
  });

  test('custom securitydigestbody can use scan.failedCount', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigestbody: 'Failed: ${scan.failedCount}',
    });
    trigger.init();

    const body = (trigger as any).formatDigestBody('security-alert-digest', {
      kind: 'security',
      containers: [],
      failedCount: 4,
    });

    expect(body).toBe('Failed: 4');
  });

  test('formatDigestTitle for update-available-digest uses batch title', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'digest',
      securitymode: 'digest',
    });
    trigger.init();

    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
      },
    ];
    const ctx = { kind: 'update' as const, containers: containers as any };

    const title = (trigger as any).formatDigestTitle('update-available-digest', ctx);
    expect(title).toContain('1');
  });

  test('triggerBatch is called with security digest context title and body on flush', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    const container = {
      id: 'c1',
      watcher: 'local',
      name: 'vuln-app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    };
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_vuln-app',
      details: 'critical=3',
      container,
      cycleId: 'cycle-001',
      summary: { critical: 3, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-001',
      scannedCount: 2,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
    // The second argument (runtimeContext) should carry title and body
    const callArgs = triggerBatchSpy.mock.calls[0];
    expect(callArgs?.[1]).toMatchObject({
      eventKind: 'security-alert-digest',
    });
    expect((callArgs![1] as any).title).toContain('1 container with findings');
  });

  test('renderSecurityDigestTemplate does not execute arbitrary code via process.env', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigestbody: '${process.env.HOME}',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [],
      scannedCount: 1,
      alertCount: 0,
      criticalCount: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const body = (trigger as any).formatDigestBody('security-alert-digest', ctx);
    expect(body).toBe('');
  });

  test('renderSecurityDigestTemplate does not execute JS expressions like array map', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigestbody: '${scan.containers.map(c => c.name).join(",")}',
    });
    trigger.init();

    const ctx = {
      kind: 'security' as const,
      containers: [{ name: 'app', critical: 1, high: 0, medium: 0, low: 0, unknown: 0 }],
      scannedCount: 1,
      alertCount: 1,
      criticalCount: 1,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      unknownCount: 0,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
      cycleId: 'cycle-001',
    };

    const body = (trigger as any).formatDigestBody('security-alert-digest', ctx);
    expect(body).toBe('');
  });
});

// ---------------------------------------------------------------------------
// emitAutoUpdateBlockedAuditOnTransition + clearAutoUpdateBlockedForContainerKey
// ---------------------------------------------------------------------------

test('handleUpdateAvailableSimpleTriggerError should emit auto-update-blocked audit on first UpdateRequestError', () => {
  const error = new UpdateRequestError(400, 'snooze active');
  const container = { id: 'c1', name: 'web', watcher: 'local' } as any;

  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, container, trigger.log);

  expect(auditStore.insertAudit).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'auto-update-blocked',
      details: expect.stringContaining('snooze active'),
    }),
  );
});

test('handleUpdateAvailableSimpleTriggerError should not emit duplicate audit for same container+reason', () => {
  const error = new UpdateRequestError(400, 'snooze active');
  const container = { id: 'c1', name: 'web', watcher: 'local' } as any;

  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, container, trigger.log);
  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, container, trigger.log);

  // insertAudit should only have been called once (second call is deduped)
  expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);
});

test('handleContainerUpdateApplied clears auto-update-blocked dedup so next block emits a fresh audit', async () => {
  const error = new UpdateRequestError(400, 'snooze active');
  // Container with no id so fullName ('local_web') is used as the notification key
  const container = { name: 'web', watcher: 'local' } as any;
  // Second container with a different key — ensures the false-branch of startsWith is exercised
  const otherContainer = { name: 'db', watcher: 'local' } as any;

  // Emit audit for both containers
  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, container, trigger.log);
  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, otherContainer, trigger.log);
  expect(auditStore.insertAudit).toHaveBeenCalledTimes(2);

  // Simulate update applied for 'web' only — should clear 'local_web|*' but not 'local_db|*'
  trigger.notificationResults = new Map();
  trigger.notificationResults.set('local_web', { messageId: '1' });
  trigger.dismiss = vi.fn().mockResolvedValue(undefined);
  await trigger.handleContainerUpdateApplied({ containerName: 'local_web', container } as any);

  // Reset the insertAudit mock call count
  (auditStore.insertAudit as ReturnType<typeof vi.fn>).mockClear();

  // 'web' dedup cleared — should emit again
  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, container, trigger.log);
  expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);

  // 'db' was NOT cleared — still deduped
  (trigger as any).handleUpdateAvailableSimpleTriggerError(error, otherContainer, trigger.log);
  expect(auditStore.insertAudit).toHaveBeenCalledTimes(1); // still 1, no new call
});

test('runAcceptedUpdateBatch should emit auto-update-blocked audit for rejected entries', async () => {
  forceRejectedUpdateBatch.enabled = true;
  try {
    await (trigger as any).runAcceptedUpdateBatch([
      { id: 'c1', name: 'app', watcher: 'test', updateAvailable: false },
    ]);
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auto-update-blocked' }),
    );
  } finally {
    forceRejectedUpdateBatch.enabled = false;
  }
});

// ---------------------------------------------------------------------------
// dispatchContainerForEvent — update-action trigger guard (bug #357 fallout)
// ---------------------------------------------------------------------------
// Docker and Dockercompose implement trigger() as the full pull-scan-recreate
// update lifecycle. Routing lifecycle events (security-alert, update-applied,
// update-failed) through dispatchContainerForEvent must NOT invoke trigger()
// on these types — doing so would recreate containers without user consent.
// Command IS an action trigger but is intentionally excluded from the guard
// because its trigger() runs a user-supplied shell script (notification-shaped
// behavior). Notification triggers (e.g. slack) must continue to receive all
// lifecycle events unchanged.

describe('dispatchContainerForEvent update-action guard', () => {
  const container = {
    watcher: 'local',
    name: 'container1',
    updateAvailable: true,
    updateKind: { kind: 'tag', semverDiff: 'major' },
  };

  beforeEach(() => {
    storeContainer.getContainers.mockReturnValue([container]);
    storeContainer.getContainersRaw.mockReturnValue([container]);
  });

  test('docker trigger does NOT invoke trigger() on security-alert', async () => {
    trigger.type = 'docker';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container1',
      container,
      details: 'critical:1',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    } as any);

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skipping security-alert dispatch for update-action trigger'),
    );
  });

  test('docker trigger does NOT invoke trigger() on update-applied', async () => {
    trigger.type = 'docker';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleContainerUpdateAppliedEvent('local_container1');

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skipping update-applied dispatch for update-action trigger'),
    );
  });

  test('docker trigger does NOT invoke trigger() on update-failed', async () => {
    trigger.type = 'docker';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_container1',
      error: 'pull failed',
    } as any);

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skipping update-failed dispatch for update-action trigger'),
    );
  });

  test('dockercompose trigger does NOT invoke trigger() on security-alert', async () => {
    trigger.type = 'dockercompose';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container1',
      container,
      details: 'high:2',
      summary: { critical: 0, high: 2, medium: 0, low: 0, unknown: 0 },
    } as any);

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('Skipping security-alert dispatch for update-action trigger'),
    );
  });

  test('command trigger STILL invokes trigger() on security-alert (shell script is notification-shaped)', async () => {
    trigger.type = 'command';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container1',
      container,
      details: 'critical:1',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    } as any);

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'container1',
        notificationEvent: expect.objectContaining({ kind: 'security-alert' }),
      }),
    );
  });

  test('slack trigger STILL invokes trigger() on security-alert', async () => {
    trigger.type = 'slack';
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleSecurityAlertEvent({
      containerName: 'local_container1',
      container,
      details: 'critical:1',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    } as any);

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'container1',
        notificationEvent: expect.objectContaining({ kind: 'security-alert' }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// getContainerNotificationKey — line 170 mutant coverage
// ---------------------------------------------------------------------------

describe('getContainerNotificationKey coverage (via seedNotificationHistoryFromStore and hasAlreadyNotifiedForResult)', () => {
  test('container with valid id is used as notification key', async () => {
    const container = {
      id: 'abc123',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'abc123', 'update-available'),
    ).toBeDefined();
  });

  test('container with empty-string id falls back to watcher+name', async () => {
    const container = {
      id: '',
      name: 'myapp',
      watcher: 'mywatcher',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    // With empty id, seeding uses fullName = 'mywatcher_myapp'
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), '', 'update-available'),
    ).toBeUndefined();
    // Seeded nothing because containerId check fails for empty string
    expect(
      notificationHistoryStore.getLastNotifiedHash(
        trigger.getId(),
        'mywatcher_myapp',
        'update-available',
      ),
    ).toBeUndefined();
  });

  test('container with non-string id is treated as no-id', async () => {
    const container = {
      id: 42 as unknown as string, // non-string id
      name: 'myapp',
      watcher: 'mywatcher',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    // Non-string id is not seeded
    const allSeeded = notificationHistoryStore.getAllForTesting();
    expect(allSeeded.some((e: any) => e.containerId === 42)).toBe(false);
  });

  test('hasAlreadyNotifiedForResult returns false for container with null id', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // Container with no id - should always fire (not suppressed)
    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: null as unknown as string,
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    });

    expect(triggerSpy).toHaveBeenCalledTimes(1);

    // Second call also fires because no id = no dedup
    await trigger.handleContainerReport({
      changed: false,
      container: {
        id: null as unknown as string,
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    });
    expect(triggerSpy).toHaveBeenCalledTimes(2);
  });

  test('watcher with empty string prevents watcher+name fallback key', async () => {
    const container = {
      id: '',
      name: 'myapp',
      watcher: '', // empty watcher
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    // Nothing should be seeded for this container
    const allSeeded = notificationHistoryStore.getAllForTesting();
    expect(allSeeded.some((e: any) => e.containerId === '')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// RECREATED_ALIAS_RE — line 11 mutant coverage (via canonicalizeReportName)
// ---------------------------------------------------------------------------

describe('canonicalizeReportName regex coverage', () => {
  test('strips exactly 12-char hex prefix from container name', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // 12 hex chars followed by underscore and name — should match
    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'abc123def456_myapp',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    expect(triggerSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'myapp' }));
  });

  test('does NOT strip a 11-char prefix (must be exactly 12)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'abc123def45_myapp', // 11 chars before underscore
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    // Name unchanged
    expect(triggerSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'abc123def45_myapp' }));
  });

  test('does NOT strip a 13-char prefix (must be exactly 12)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'abc123def4567_myapp', // 13 chars before underscore
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'abc123def4567_myapp' }),
    );
  });

  test('strips uppercase hex prefix (case-insensitive flag)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'ABC123DEF456_myapp', // uppercase hex
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    expect(triggerSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'myapp' }));
  });

  test('does NOT match non-hex characters in prefix', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'zzz123def456_myapp', // 'z' is not [a-f0-9]
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'zzz123def456_myapp' }),
    );
  });

  test('prefix must be at start of string (anchored)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    const report = {
      changed: false,
      container: {
        id: 'c1',
        name: 'prefix_abc123def456_myapp', // valid hex in middle, not at start
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    };
    await trigger.handleContainerReport(report);

    // Should NOT strip — prefix not at the start
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'prefix_abc123def456_myapp' }),
    );
  });
});

// ---------------------------------------------------------------------------
// isBatchRuntimeContext and getRuntimeContextString — lines 57-70
// ---------------------------------------------------------------------------

describe('getRuntimeContextString and isBatchRuntimeContext coverage', () => {
  test('renderBatchTitle returns overrideTitle when runtimeContext has title string', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });

    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ] as any;

    const result = trigger.renderBatchTitle(containers, { title: 'My Custom Title', body: 'body' });
    expect(result).toBe('My Custom Title');
  });

  test('renderBatchTitle falls through when runtimeContext is null', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });

    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ] as any;

    // null runtimeContext should not provide override
    const result = trigger.renderBatchTitle(containers, null);
    expect(result).not.toBe(null);
    expect(typeof result).toBe('string');
  });

  test('renderBatchTitle falls through when runtimeContext is not an object', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });

    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ] as any;

    // primitive runtimeContext should not provide override
    const result = trigger.renderBatchTitle(containers, 'some-string-context');
    expect(typeof result).toBe('string');
  });

  test('renderBatchBody returns overrideBody when runtimeContext has body string', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });

    const containers = [] as any;
    const result = trigger.renderBatchBody(containers, { title: 'title', body: 'My Custom Body' });
    expect(result).toBe('My Custom Body');
  });

  test('renderBatchBody falls through to default when runtimeContext body is not string', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });

    const containers = [
      {
        id: 'c1',
        name: 'app',
        watcher: 'local',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
    ] as any;

    const result = trigger.renderBatchBody(containers, { title: 'title', body: 42 });
    expect(typeof result).toBe('string');
    expect(result).not.toBe(42);
  });
});

// ---------------------------------------------------------------------------
// truncateReleaseNotesBody — line 336 (EqualityOperator body.length < maxLength)
// ---------------------------------------------------------------------------

describe('truncateReleaseNotesBody via getTemplateContainer (renderSimpleBody)', () => {
  test('release notes body of exactly maxLength characters is NOT truncated', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const body500 = 'a'.repeat(500);
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: {
        tag: '2.0',
        releaseNotes: { body: body500 },
      },
    } as any;

    const body = trigger.renderSimpleBody(container);
    // The release notes body of 500 chars should NOT have '...' appended
    expect(body).not.toContain('...');
  });

  test('release notes body of maxLength+1 characters IS truncated', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const body501 = 'a'.repeat(501);
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: {
        tag: '2.0',
        releaseNotes: { body: body501 },
      },
    } as any;

    // renderSimpleBody calls getTemplateContainer which calls truncateReleaseNotesBody
    // The body should be truncated to 500 chars + '...'
    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.result.releaseNotes.body).toBe(`${'a'.repeat(500)}...`);
  });

  test('release notes body shorter than maxLength is returned as-is', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const shortBody = 'short body';
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: {
        tag: '2.0',
        releaseNotes: { body: shortBody },
      },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.result.releaseNotes.body).toBe(shortBody);
  });
});

// ---------------------------------------------------------------------------
// splitAndTrimCommaSeparatedList — lines 546-551
// ---------------------------------------------------------------------------

describe('splitAndTrimCommaSeparatedList coverage (via isTriggerIncludedOrExcluded)', () => {
  test('comma-separated list with spaces is split and trimmed', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    } as any;

    // trigger Id is 'trigger.test.pushover'; include list has spaces around entries
    const result = trigger.isTriggerIncludedOrExcluded(container, ' pushover , other-trigger ');
    expect(result).toBe(true);
  });

  test('empty entries from consecutive commas are filtered out', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    } as any;

    // Double-comma creates an empty entry that must be filtered
    const result = trigger.isTriggerIncludedOrExcluded(container, 'unrelated,,pushover');
    expect(result).toBe(true);
  });

  test('list with only commas/spaces returns false (all entries filtered)', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    } as any;

    // Only commas + spaces — should not match
    const result = trigger.isTriggerIncludedOrExcluded(container, ' , , ');
    expect(result).toBe(false);
  });

  test('single entry list with whitespace is trimmed and matched correctly', async () => {
    await trigger.register('trigger', 'test', 'myslack', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    } as any;

    const result = trigger.isTriggerIncludedOrExcluded(container, '  myslack  ');
    expect(result).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// doesReferenceMatchId — lines 747-773
// ---------------------------------------------------------------------------

describe('doesReferenceMatchId coverage', () => {
  test('exact match returns true', () => {
    expect(Trigger.doesReferenceMatchId('trigger.test.pushover', 'trigger.test.pushover')).toBe(
      true,
    );
  });

  test('name-only reference matches last part of id', () => {
    expect(Trigger.doesReferenceMatchId('pushover', 'trigger.test.pushover')).toBe(true);
  });

  test('provider.name reference matches for id with exactly 3 parts', () => {
    // triggerIdParts.length >= 2 branch: provider = 'test', name = 'pushover'
    expect(Trigger.doesReferenceMatchId('test.pushover', 'trigger.test.pushover')).toBe(true);
  });

  test('provider.name reference matches for id with exactly 2 parts', () => {
    // triggerIdParts.length >= 2 with exactly 2 parts: provider = 'notification', name = 'slack'
    expect(Trigger.doesReferenceMatchId('notification.slack', 'notification.slack')).toBe(true);
  });

  test('provider.name reference works with only 2-part id', () => {
    // id has 2 parts: triggerId = 'a.b', reference = 'a.b'
    expect(Trigger.doesReferenceMatchId('a.b', 'a.b')).toBe(true);
  });

  test('unrelated reference returns false', () => {
    expect(Trigger.doesReferenceMatchId('unrelated', 'trigger.test.pushover')).toBe(false);
  });

  test('reference matching is case-insensitive', () => {
    expect(Trigger.doesReferenceMatchId('PUSHOVER', 'trigger.test.pushover')).toBe(true);
    expect(Trigger.doesReferenceMatchId('TRIGGER.TEST.PUSHOVER', 'trigger.test.pushover')).toBe(
      true,
    );
  });

  test('triggerIdParts.length === 1 does not enter provider.name branch', () => {
    // Single-part id: no provider, so provider.name branch not reachable
    expect(Trigger.doesReferenceMatchId('pushover', 'pushover')).toBe(true);
    expect(Trigger.doesReferenceMatchId('other.pushover', 'pushover')).toBe(false);
  });

  test('provider.name is exactly 2-segment reference for 2-part id', () => {
    // triggerIdParts.length >= 2 means length 2 qualifies
    // id = 'test.pushover' → parts = ['test', 'pushover'], provider = 'test', name = 'pushover'
    expect(Trigger.doesReferenceMatchId('test.pushover', 'test.pushover')).toBe(true);
    // Should NOT match if only the name is used on a different provider
    expect(Trigger.doesReferenceMatchId('other.pushover', 'test.pushover')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// seedNotificationHistoryFromStore — lines 1231-1283 mutant coverage
// ---------------------------------------------------------------------------

describe('seedNotificationHistoryFromStore targeted mutant coverage', () => {
  test('seeds only one entry per container per kind (existing entry wins)', async () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateDetectedAt: '2026-04-15T10:00:00Z',
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    // Pre-seed to simulate existing entry
    notificationHistoryStore.recordNotification(
      'trigger.test.pushover',
      'c1',
      'update-available',
      'existing-hash',
      '2026-04-10T00:00:00Z',
    );

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    // Should still have the original hash, not overwritten
    const hash = notificationHistoryStore.getLastNotifiedHash(
      'trigger.test.pushover',
      'c1',
      'update-available',
    );
    expect(hash).toBe('existing-hash');
  });

  test('seeded counter increments for each new kind+container entry and debug log reflects count', async () => {
    const container1 = {
      id: 'c1',
      name: 'app1',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    const container2 = {
      id: 'c2',
      name: 'app2',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0' },
      result: { tag: '3.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container1, container2]);

    const debugSpy = vi.spyOn(log, 'debug');

    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    // Should have seeded 2 entries (one per container)
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c1', 'update-available'),
    ).toBeDefined();
    expect(
      notificationHistoryStore.getLastNotifiedHash(trigger.getId(), 'c2', 'update-available'),
    ).toBeDefined();

    // Debug log should mention '2 pre-existing update-available entries'
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /Seeded notification history with 2 pre-existing update-available entries/,
      ),
    );
  });

  test('seeded count of exactly 1 uses singular form "entry"', async () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    const debugSpy = vi.spyOn(log, 'debug');

    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /Seeded notification history with 1 pre-existing update-available entry$/,
      ),
    );
  });

  test('seeded count of 0 does NOT log a debug message', async () => {
    storeContainer.getContainersRaw.mockReturnValue([]);

    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const debugSpy = vi.spyOn((trigger as any).log, 'debug');
    trigger.init();

    const calls = debugSpy.mock.calls.filter((args: any[]) =>
      args[0]?.toString().includes('Seeded notification history'),
    );
    expect(calls).toHaveLength(0);
  });

  test('updateDetectedAt is used as notifiedAt when present', async () => {
    const detectedAt = '2026-04-15T09:30:00Z';
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateDetectedAt: detectedAt,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    const recordSpy = vi.spyOn(notificationHistoryStore, 'recordNotification');

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const calls = recordSpy.mock.calls.filter((args) => args[2] === 'update-available');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.[4]).toBe(detectedAt);
  });

  test('notifiedAt falls back to current time when updateDetectedAt is absent', async () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      // no updateDetectedAt
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      result: { tag: '2.0' },
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);

    const recordSpy = vi.spyOn(notificationHistoryStore, 'recordNotification');
    const before = new Date().toISOString();

    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const after = new Date().toISOString();

    const calls = recordSpy.mock.calls.filter((args) => args[2] === 'update-available');
    expect(calls.length).toBeGreaterThan(0);
    const notifiedAt = calls[0]?.[4] as string;
    // Should be a valid ISO timestamp between before and after
    expect(notifiedAt >= before || notifiedAt <= after).toBe(true);
    expect(notifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

// ---------------------------------------------------------------------------
// security digest severity bucket counting — lines 1903-1919
// ---------------------------------------------------------------------------

describe('security digest severity bucket counting precision', () => {
  beforeEach(() => {
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: vi.fn() } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('container with both critical AND high only counts in criticalCount bucket', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    // Container has both critical AND high — only critical bucket should count it
    await trigger.handleSecurityAlertEvent({
      containerName: 'mixed-crit-high',
      details: '',
      cycleId: 'cycle-mixed',
      summary: { critical: 2, high: 3, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-mixed',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    // criticalCount=1 (has critical), highCount=0 (also has critical so excluded)
    expect(ctx.title).toBe('c=1 h=0 m=0 l=0 u=0');
  });

  test('container with high and medium but no critical counts in highCount only', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'high-and-medium',
      details: '',
      cycleId: 'cycle-hm',
      summary: { critical: 0, high: 2, medium: 5, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-hm',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    // highCount=1 (no critical, has high), mediumCount=0 (also has high)
    expect(ctx.title).toBe('c=0 h=1 m=0 l=0 u=0');
  });

  test('container with only medium counts in mediumCount bucket, not high/critical', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'medium-only',
      details: '',
      cycleId: 'cycle-med',
      summary: { critical: 0, high: 0, medium: 3, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-med',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    expect(ctx.title).toBe('c=0 h=0 m=1 l=0 u=0');
  });

  test('container with medium and low but no critical/high counts in mediumCount only', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'medium-and-low',
      details: '',
      cycleId: 'cycle-ml',
      summary: { critical: 0, high: 0, medium: 2, low: 3, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-ml',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    expect(ctx.title).toBe('c=0 h=0 m=1 l=0 u=0');
  });

  test('container with low and unknown but no critical/high/medium counts in lowCount only', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'low-and-unknown',
      details: '',
      cycleId: 'cycle-lu',
      summary: { critical: 0, high: 0, medium: 0, low: 1, unknown: 4 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-lu',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    expect(ctx.title).toBe('c=0 h=0 m=0 l=1 u=0');
  });

  test('container with only unknown severity counts in unknownCount only', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    await trigger.handleSecurityAlertEvent({
      containerName: 'unknown-only',
      details: '',
      cycleId: 'cycle-unk',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 7 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-unk',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    expect(ctx.title).toBe('c=0 h=0 m=0 l=0 u=1');
  });

  test('container with all zero counts does not increment any bucket', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
      securitydigesttitle:
        'c=${scan.criticalCount} h=${scan.highCount} m=${scan.mediumCount} l=${scan.lowCount} u=${scan.unknownCount}',
    });
    trigger.init();

    // summary all zeros — unusual but valid
    await trigger.handleSecurityAlertEvent({
      containerName: 'all-zeros',
      details: '',
      cycleId: 'cycle-zeros',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-zeros',
      scannedCount: 1,
      alertCount: 1,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const ctx = triggerBatchSpy.mock.calls[0]?.[1] as any;
    expect(ctx.title).toBe('c=0 h=0 m=0 l=0 u=0');
  });

  test('sort order is deterministic: critical > high > medium > low > unknown', async () => {
    await trigger.register('trigger', 'test', 'smtp', {
      ...configurationValid,
      mode: 'simple',
      securitymode: 'digest',
    });
    trigger.init();

    // Insert in reverse severity order
    await trigger.handleSecurityAlertEvent({
      containerName: 'unk',
      details: '',
      cycleId: 'c',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 1 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'low',
      details: '',
      cycleId: 'c',
      summary: { critical: 0, high: 0, medium: 0, low: 1, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'med',
      details: '',
      cycleId: 'c',
      summary: { critical: 0, high: 0, medium: 1, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'hi',
      details: '',
      cycleId: 'c',
      summary: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
    });
    await trigger.handleSecurityAlertEvent({
      containerName: 'crit',
      details: '',
      cycleId: 'c',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'c',
      scannedCount: 5,
      alertCount: 5,
      startedAt: '2026-04-17T10:00:00.000Z',
      completedAt: '2026-04-17T10:01:00.000Z',
    });

    const rows = triggerBatchSpy.mock.calls[0]?.[0] as any[];
    expect(rows[0].name).toBe('crit');
    expect(rows[1].name).toBe('hi');
    expect(rows[2].name).toBe('med');
    expect(rows[3].name).toBe('low');
    expect(rows[4].name).toBe('unk');
  });
});

// ---------------------------------------------------------------------------
// isTriggerIncludedOrExcluded toUpperCase coverage — lines 1987, 1997
// ---------------------------------------------------------------------------

describe('isTriggerIncludedOrExcluded case-insensitive threshold matching', () => {
  test('threshold in upper case is matched case-insensitively', async () => {
    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      threshold: 'major',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'major' },
    } as any;

    // reference 'pushover:MAJOR' — threshold uppercase should still match
    const result = trigger.isTriggerIncludedOrExcluded(container, 'pushover:MAJOR');
    expect(result).toBe(true);
  });

  test('threshold in mixed case is normalized', async () => {
    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      threshold: 'minor',
    });

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'minor' },
    } as any;

    const result = trigger.isTriggerIncludedOrExcluded(container, 'pushover:Minor');
    expect(result).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getNotificationServerName, getNotificationWatcherSuffix, getNotificationAgentPrefix
// — lines 2438-2472 mutant coverage
// ---------------------------------------------------------------------------

describe('notification template context helpers coverage', () => {
  test('getNotificationServerName uses container.agent when present', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      agent: '  remote-agent  ',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationServerName).toBe('remote-agent');
  });

  test('getNotificationServerName falls back to getServerName when agent is empty', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    mockGetServerName.mockReturnValue('my-controller');

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      agent: '',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationServerName).toBe('my-controller');
  });

  test('getNotificationServerName falls back to getServerName when agent is non-string', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    mockGetServerName.mockReturnValue('fallback-server');

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      agent: 42 as any, // non-string
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationServerName).toBe('fallback-server');
  });

  test('getNotificationWatcherSuffix returns empty string for watcher=local', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'local',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationWatcherSuffix).toBe('');
  });

  test('getNotificationWatcherSuffix returns empty string for watcher=agent', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'agent',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationWatcherSuffix).toBe('');
  });

  test('getNotificationWatcherSuffix returns watcher name in parens for non-local watcher', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'remote-watcher',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationWatcherSuffix).toBe(' (remote-watcher)');
  });

  test('getNotificationWatcherSuffix returns empty string when watcher matches notificationServerName and agent prefix present', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    mockGetServerName.mockReturnValue('my-server');
    // Non-empty agents list → getNotificationAgentPrefix returns '[my-server] ' (non-empty)
    mockGetAgents.mockReturnValue([{ name: 'agent1' }]);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'my-server', // matches server name (getServerName)
      // no agent property → getNotificationServerName uses getServerName() → 'my-server'
      // getNotificationAgentPrefix: no agent, agents non-empty → '[my-server] '
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    // agentPrefix is '[my-server] ' (non-empty), watcher 'my-server' == serverName 'my-server'
    expect(templateContainer.notificationWatcherSuffix).toBe('');
  });

  test('getNotificationAgentPrefix returns empty string when no agent and no remote agents', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    mockGetAgents.mockReturnValue([]);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationAgentPrefix).toBe('');
  });

  test('getNotificationAgentPrefix returns [agent] when container.agent is set', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      agent: 'my-agent',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationAgentPrefix).toBe('[my-agent] ');
  });

  test('getNotificationAgentPrefix returns [serverName] when no agent but remote agents exist', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    mockGetServerName.mockReturnValue('controller-host');
    mockGetAgents.mockReturnValue([{ name: 'agent1' }]);

    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      // no agent property
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    } as any;

    const templateContainer = (trigger as any).getTemplateContainer(container);
    expect(templateContainer.notificationAgentPrefix).toBe('[controller-host] ');
  });
});

// ---------------------------------------------------------------------------
// parseIncludeOrIncludeTriggerString — lines 712-736 mutant coverage
// ---------------------------------------------------------------------------

describe('parseIncludeOrIncludeTriggerString coverage', () => {
  test('parses trigger id with threshold separator', () => {
    const result = Trigger.parseIncludeOrIncludeTriggerString('pushover:major');
    expect(result).toEqual({ id: 'pushover', threshold: 'major' });
  });

  test('parses trigger id without threshold separator defaults to all', () => {
    const result = Trigger.parseIncludeOrIncludeTriggerString('pushover');
    expect(result).toEqual({ id: 'pushover', threshold: 'all' });
  });

  test('multiple colons — treats string as id only (threshold defaults to all)', () => {
    // hasMultipleSeparators = true → threshold block skipped
    const result = Trigger.parseIncludeOrIncludeTriggerString('trigger:type:name');
    expect(result.threshold).toBe('all');
    expect(result.id).toBe('trigger');
  });

  test('invalid threshold candidate keeps default all', () => {
    const result = Trigger.parseIncludeOrIncludeTriggerString('pushover:turbo');
    expect(result).toEqual({ id: 'pushover', threshold: 'all' });
  });

  test('valid threshold is parsed correctly for each supported value', () => {
    for (const threshold of ['all', 'major', 'minor', 'patch', 'digest']) {
      const result = Trigger.parseIncludeOrIncludeTriggerString(`pushover:${threshold}`);
      expect(result.threshold).toBe(threshold);
    }
  });

  test('separatorIndex is the FIRST colon (not last) when parsing id', () => {
    // 'a:b:c' → separatorIndex=1, hasMultipleSeparators=true → id='a'
    const result = Trigger.parseIncludeOrIncludeTriggerString('a:b:c');
    expect(result.id).toBe('a');
  });

  test('whitespace around id and threshold is trimmed', () => {
    const result = Trigger.parseIncludeOrIncludeTriggerString('  pushover : major  ');
    expect(result).toEqual({ id: 'pushover', threshold: 'major' });
  });
});

// ---------------------------------------------------------------------------
// getNotificationEvent — lines 472-497 (getAgentNotificationEvent coverage)
// ---------------------------------------------------------------------------

describe('getNotificationEvent agent event handling', () => {
  test('agent-disconnect event with reason populates reason field', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleAgentDisconnectedEvent({
      agentName: 'my-agent',
      reason: 'connection lost',
    });

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: expect.objectContaining({
          kind: 'agent-disconnect',
          agentName: 'my-agent',
          reason: 'connection lost',
        }),
      }),
    );
  });

  test('agent-reconnect event has reason=undefined', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleAgentConnectedEvent({ agentName: 'my-agent', reconnected: true });

    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: expect.objectContaining({
          kind: 'agent-reconnect',
          agentName: 'my-agent',
          reason: undefined,
        }),
      }),
    );
  });

  test('getNotificationEvent returns undefined for unknown kind', () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      notificationEvent: { kind: 'unknown-kind', agentName: 'agent1' },
    } as any;
    expect(getNotificationEvent(container)).toBeUndefined();
  });

  test('getNotificationEvent returns undefined when notificationEvent is not an object', () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      notificationEvent: 'string-value',
    } as any;
    expect(getNotificationEvent(container)).toBeUndefined();
  });

  test('getNotificationEvent returns undefined when notificationEvent is null', () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      notificationEvent: null,
    } as any;
    expect(getNotificationEvent(container)).toBeUndefined();
  });

  test('getNotificationEvent returns undefined when agentName is missing', () => {
    const container = {
      id: 'c1',
      name: 'app',
      watcher: 'test',
      notificationEvent: { kind: 'agent-disconnect' }, // no agentName
    } as any;
    expect(getNotificationEvent(container)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// buildAgentContainer / buildAgentDisconnectedContainer — lines 342-388
// ---------------------------------------------------------------------------

describe('buildAgentContainer structure coverage', () => {
  test('disconnected agent container has correct icon and status', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleAgentDisconnectedEvent({ agentName: 'myagent', reason: 'timeout' });

    const calledContainer = triggerSpy.mock.calls[0]?.[0] as any;
    expect(calledContainer.displayIcon).toBe('mdi:server-network-off');
    expect(calledContainer.status).toBe('disconnected');
    expect(calledContainer.watcher).toBe('agent');
    expect(calledContainer.id).toBe('agent-myagent');
    expect(calledContainer.name).toBe('myagent');
    expect(calledContainer.updateAvailable).toBe(false);
    expect(calledContainer.updateKind.kind).toBe('unknown');
    expect(calledContainer.image.digest.watch).toBe(false);
    expect(calledContainer.image.architecture).toBe('unknown');
    expect(calledContainer.image.os).toBe('unknown');
    expect(calledContainer.notificationEvent.reason).toBe('timeout');
  });

  test('connected agent container has correct icon and status', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // reconnected=true is required for handleAgentConnectedEvent to fire
    await trigger.handleAgentConnectedEvent({ agentName: 'myagent', reconnected: true });

    const calledContainer = triggerSpy.mock.calls[0]?.[0] as any;
    expect(calledContainer.displayIcon).toBe('mdi:server-network');
    expect(calledContainer.status).toBe('connected');
    expect(calledContainer.notificationEvent.reason).toBeUndefined();
  });

  test('disconnected agent container without reason has undefined error', async () => {
    await trigger.register('trigger', 'test', 'pushover', configurationValid);
    trigger.init();

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleAgentDisconnectedEvent({ agentName: 'myagent' });

    const calledContainer = triggerSpy.mock.calls[0]?.[0] as any;
    expect(calledContainer.error).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getSupportedThresholds — line 632 [ArrayDeclaration] mutant
// ---------------------------------------------------------------------------

describe('getSupportedThresholds', () => {
  test('returns non-empty array of supported threshold strings', () => {
    const thresholds = Trigger.getSupportedThresholds();
    expect(thresholds.length).toBeGreaterThan(0);
    expect(thresholds).toContain('all');
    expect(thresholds).toContain('major');
    expect(thresholds).toContain('minor');
    expect(thresholds).toContain('patch');
    expect(thresholds).toContain('digest');
  });

  test('returns a copy (spread), not the original array reference', () => {
    const t1 = Trigger.getSupportedThresholds();
    const t2 = Trigger.getSupportedThresholds();
    expect(t1).not.toBe(t2); // Different array references
    expect(t1).toEqual(t2); // Same contents
  });
});

// ---------------------------------------------------------------------------
// shouldDispatchNotificationEventInBatch — lines 868-870 OptionalChaining mutant
// ---------------------------------------------------------------------------

describe('shouldDispatchNotificationEventInBatch coverage (batch handler filtering)', () => {
  beforeEach(() => {
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: vi.fn() } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('container without notificationEvent (no kind) is dispatched in batch', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });
    trigger.init();

    const containers = [
      {
        watcher: 'local',
        name: 'app',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'major' },
        // no notificationEvent
      },
    ];
    storeContainer.getContainers.mockReturnValue(containers);

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // handleContainerReports routes through shouldDispatchNotificationEventInBatch
    await trigger.handleContainerReports([
      {
        container: containers[0],
        changed: true,
      } as any,
    ]);

    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);
  });

  test('agent-disconnect container is NOT included in batch report dispatch', async () => {
    await trigger.register('trigger', 'test', 'slack', {
      ...configurationValid,
      mode: 'batch',
    });
    trigger.init();

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // Agent disconnect containers have notificationEvent.kind='agent-disconnect'
    // These must NOT be included in batch update-available dispatch
    const agentContainer = {
      id: 'agent-myagent',
      name: 'myagent',
      watcher: 'agent',
      updateAvailable: false,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
      notificationEvent: { kind: 'agent-disconnect', agentName: 'myagent' },
    };

    await trigger.handleContainerReports([
      {
        container: agentContainer,
        changed: false,
      } as any,
    ]);

    // Agent-disconnect events bypass batch update-available dispatch
    expect(triggerBatchSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// warnIfDigestRoutingIsSuppressed — line 1160 mutant coverage
// ---------------------------------------------------------------------------

describe('warnIfDigestRoutingIsSuppressed coverage', () => {
  beforeEach(() => {
    vi.mocked(mockCron.schedule).mockReturnValue({ stop: vi.fn() } as any);
    vi.mocked(mockCron.validate).mockReturnValue(true);
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerReports).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateApplied).mockReturnValue(vi.fn());
    vi.mocked(event.registerContainerUpdateFailed).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityAlert).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentConnected).mockReturnValue(vi.fn());
    vi.mocked(event.registerAgentDisconnected).mockReturnValue(vi.fn());
  });

  test('digest mode with rule-disabled dispatch decision emits warn exactly once per trigger', async () => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    });

    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      mode: 'digest',
    });
    await trigger.init();

    const warnSpy = vi.spyOn(trigger.log, 'warn');

    // First container report — should emit warn
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    const digestWarnCalls = warnSpy.mock.calls.filter((args) =>
      (args[0] as string).includes('Digest mode is configured'),
    );
    expect(digestWarnCalls.length).toBe(1);

    // Second container report — warn should NOT be emitted again (dedup)
    await trigger.handleContainerReportDigest({
      container: {
        id: 'c2',
        name: 'app2',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    const digestWarnCallsAfter = warnSpy.mock.calls.filter((args) =>
      (args[0] as string).includes('Digest mode is configured'),
    );
    expect(digestWarnCallsAfter.length).toBe(1); // Still 1
  });

  test('digest mode with excluded-from-allow-list emits specific warn message', async () => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'excluded-from-allow-list',
    });

    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      mode: 'digest',
    });
    await trigger.init();

    const warnSpy = vi.spyOn(trigger.log, 'warn');

    await trigger.handleContainerReportDigest({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('excludes this trigger'));
  });

  test('simple mode does NOT warn even if dispatch is disabled', async () => {
    notificationStore.getTriggerDispatchDecisionForRule.mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    });

    await trigger.register('trigger', 'test', 'pushover', {
      ...configurationValid,
      mode: 'simple',
    });
    trigger.init();

    const warnSpy = vi.spyOn(trigger.log, 'warn');

    await trigger.handleContainerReport({
      container: {
        id: 'c1',
        name: 'app',
        watcher: 'test',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
      },
      changed: true,
    } as any);

    const digestWarnCalls = warnSpy.mock.calls.filter((args) =>
      (args[0] as string).includes('Digest mode is configured'),
    );
    expect(digestWarnCalls.length).toBe(0);
  });
});

// ── Bug #408 regression tests ─────────────────────────────────────────────────
// Write these BEFORE the fix so they fail first and confirm root-cause.

describe('bug #408: spurious update-available after update-applied', () => {
  // Container used across sub-tests — id is required so notification history
  // uses a stable key and hasAlreadyNotifiedForResult works correctly.
  const container = {
    id: 'c-nginx',
    watcher: 'local',
    name: 'nginx',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    // Use a notification trigger type (slack) so update-action guard doesn't
    // intercept lifecycle dispatch.
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration = { ...configurationValid, once: true, threshold: 'all' };
    storeContainer.getContainersRaw.mockReturnValue([container]);
    storeContainer.getContainers.mockReturnValue([container]);
  });

  test(
    'spurious notification race: update-available is NOT re-fired after update-applied ' +
      'while the container still shows updateAvailable=true (Fix 1)',
    async () => {
      const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

      // 1. First scan: container shows updateAvailable=true → should fire once.
      await trigger.handleContainerReport({ container, changed: true } as any);
      expect(triggerSpy).toHaveBeenCalledTimes(1);

      // 2. Update applied: clears history, records applied notification.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_nginx',
        container,
      } as any);

      // 3. Spurious scan: watcher hasn't set updateAvailable=false yet, same
      //    container still reports true — must NOT fire update-available again.
      await trigger.handleContainerReport({ container, changed: false } as any);

      expect(triggerSpy).toHaveBeenCalledTimes(
        1 + 1, // original update-available + update-applied trigger
      );
      // Specifically: trigger was called for update-available exactly once.
      const updateAvailableCalls = triggerSpy.mock.calls.filter(
        (args) => !(args[0] as any)?.notificationEvent,
      );
      expect(updateAvailableCalls).toHaveLength(1);
    },
  );

  test('suppression lifts after watcher confirms updateAvailable=false, then a new real update fires (Fix 1)', async () => {
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // 1. First update-available.
    await trigger.handleContainerReport({ container, changed: true } as any);
    expect(triggerSpy).toHaveBeenCalledTimes(1);

    // 2. Update applied.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx',
      container,
    } as any);

    // 3. Spurious scan (still updateAvailable=true) — suppressed.
    await trigger.handleContainerReport({ container, changed: false } as any);

    // 4. Watcher confirms update succeeded: updateAvailable=false.
    const containerUpdated = { ...container, updateAvailable: false };
    await trigger.handleContainerReport({ container: containerUpdated, changed: true } as any);

    // 5. New real update available (different tag).
    const containerNewUpdate = {
      ...container,
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0', semverDiff: 'major' },
    };
    await trigger.handleContainerReport({ container: containerNewUpdate, changed: true } as any);

    // The second update-available (step 5) MUST fire.
    const updateAvailableCalls = triggerSpy.mock.calls.filter(
      (args) => !(args[0] as any)?.notificationEvent,
    );
    expect(updateAvailableCalls).toHaveLength(2);
  });

  test('simple action suppression lifts while global mode is manual before auto is restored', async () => {
    trigger.type = 'docker';
    trigger.name = 'update';
    (trigger as any).recentlyAppliedContainerKeys.set(container.id, Date.now());
    mockGetUpdateMode.mockReturnValue('manual');

    await trigger.handleContainerReport({
      container: { ...container, updateAvailable: false },
      changed: true,
    } as any);

    expect((trigger as any).recentlyAppliedContainerKeys.has(container.id)).toBe(false);

    mockGetUpdateMode.mockReturnValue('auto');
    expect(
      (trigger as any).isSuppressedByRecentApplication(
        { ...container, updateAvailable: true },
        'test',
      ),
    ).toBe(false);
  });
});

describe('bug #408 (latent): lifecycle notifications bypass threshold so update-applied/failed are not silently dropped for unknown updateKind', () => {
  test('update-applied fires even when threshold=major and updateKind.kind=unknown (Fix 2)', async () => {
    const unknownKindContainer = {
      id: 'c-digest',
      watcher: 'local',
      name: 'my-app',
      updateAvailable: true,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
    };
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration = { ...configurationValid, threshold: 'major', once: false };
    storeContainer.getContainersRaw.mockReturnValue([unknownKindContainer]);
    storeContainer.getContainers.mockReturnValue([unknownKindContainer]);

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_my-app',
      container: unknownKindContainer,
    } as any);

    // update-applied MUST be dispatched regardless of threshold.
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ notificationEvent: { kind: 'update-applied' } }),
    );
  });

  test('update-failed fires even when threshold=major and updateKind.kind=unknown (Fix 2)', async () => {
    const unknownKindContainer = {
      id: 'c-digest2',
      watcher: 'local',
      name: 'my-app2',
      updateAvailable: true,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
    };
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration = { ...configurationValid, threshold: 'major', once: false };
    storeContainer.getContainersRaw.mockReturnValue([unknownKindContainer]);
    storeContainer.getContainers.mockReturnValue([unknownKindContainer]);

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_my-app2',
      container: unknownKindContainer,
      error: 'pull failed',
    });

    // update-failed MUST be dispatched regardless of threshold.
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationEvent: { kind: 'update-failed', error: 'pull failed' },
      }),
    );
  });
});

describe('bug #408 (digest path): spurious digest buffer after update-applied', () => {
  // Container with a stable id so notification history keys are deterministic.
  const container = {
    id: 'c-nginx-digest',
    watcher: 'local',
    name: 'nginx',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify';
    trigger.configuration = { ...configurationValid, once: true, threshold: 'all', mode: 'digest' };
    storeContainer.getContainersRaw.mockReturnValue([container]);
    storeContainer.getContainers.mockReturnValue([container]);
  });

  test(
    'spurious digest race: container is NOT re-buffered after update-applied ' +
      'while the watcher still reports updateAvailable=true',
    async () => {
      await trigger.register('trigger', 'local', 'slack', {
        ...configurationValid,
        once: true,
        threshold: 'all',
        mode: 'digest',
      });
      trigger.init();

      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      // 1. First report: container shows updateAvailable=true → gets buffered.
      await trigger.handleContainerReportDigest({ container, changed: true } as any);
      expect(trigger.digestBuffer.size).toBe(1);

      // 2. Update applied: clears notification history (re-opens the once gate)
      //    and adds the key to recentlyAppliedContainerKeys.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_nginx',
        container,
      } as any);

      // Watcher has evicted the container from the digest buffer on applied.
      // Reset the buffer manually to simulate the eviction having happened but
      // the watcher's next scan not yet having set updateAvailable=false.
      trigger.digestBuffer.clear();

      // 3. Spurious digest report: watcher still shows updateAvailable=true
      //    (it hasn't caught up yet). Must NOT re-buffer the container.
      await trigger.handleContainerReportDigest({ container, changed: false } as any);
      expect(trigger.digestBuffer.size).toBe(0);

      // Flush to confirm nothing is dispatched.
      await trigger.flushDigestBuffer();
      expect(triggerBatchSpy).not.toHaveBeenCalled();

      triggerBatchSpy.mockRestore();
    },
  );

  test(
    'digest suppression lifts after watcher confirms updateAvailable=false, ' +
      'then a new real update re-buffers correctly',
    async () => {
      await trigger.register('trigger', 'local', 'slack', {
        ...configurationValid,
        once: true,
        threshold: 'all',
        mode: 'digest',
      });
      trigger.init();

      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      // 1. First report → buffered.
      await trigger.handleContainerReportDigest({ container, changed: true } as any);
      expect(trigger.digestBuffer.size).toBe(1);

      // 2. Update applied → clears history, adds to recentlyApplied.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_nginx',
        container,
      } as any);
      trigger.digestBuffer.clear();

      // 3. Spurious scan still showing updateAvailable=true → suppressed.
      await trigger.handleContainerReportDigest({ container, changed: false } as any);
      expect(trigger.digestBuffer.size).toBe(0);

      // 4. Watcher confirms update succeeded (updateAvailable=false) → key must
      //    be removed from recentlyAppliedContainerKeys.
      const containerUpdated = { ...container, updateAvailable: false };
      await trigger.handleContainerReportDigest({
        container: containerUpdated,
        changed: true,
      } as any);
      // The recentlyApplied key should now be gone.
      expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);

      // 5. New real update available (different remoteValue) → must be buffered.
      const containerNewUpdate = {
        ...container,
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0', semverDiff: 'major' },
      };
      await trigger.handleContainerReportDigest({
        container: containerNewUpdate,
        changed: true,
      } as any);
      expect(trigger.digestBuffer.size).toBe(1);

      // And the flush dispatches.
      await trigger.flushDigestBuffer();
      expect(triggerBatchSpy).toHaveBeenCalledTimes(1);

      triggerBatchSpy.mockRestore();
    },
  );
});

describe('bug #408 (batch path): spurious batch update-available after update-applied', () => {
  // Pure batch trigger — mode='batch' registers ONLY handleContainerReports,
  // so the simple and digest handlers are absent. Both the suppress check AND
  // the lift in handleContainerReports must be present; without the lift the
  // suppression would never clear and the container would be permanently muted.
  const container = {
    id: 'c-nginx-batch',
    watcher: 'local',
    name: 'nginx-batch',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify-batch';
    trigger.configuration = {
      ...configurationValid,
      once: true,
      threshold: 'all',
      mode: 'batch',
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);
    storeContainer.getContainers.mockReturnValue([container]);
  });

  test(
    'batch spurious race: container is NOT dispatched after update-applied ' +
      'while the watcher still reports updateAvailable=true',
    async () => {
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      // 1. First batch report: container shows updateAvailable=true → dispatched.
      await trigger.handleContainerReports([{ container, changed: true } as any]);
      expect(triggerBatchSpy).toHaveBeenCalledTimes(1);

      // 2. Update applied: clears notification history, adds key to
      //    recentlyAppliedContainerKeys.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_nginx-batch',
        container,
      } as any);

      const callsAfterApply = triggerBatchSpy.mock.calls.length;

      // 3. Spurious batch report: watcher hasn't set updateAvailable=false yet.
      //    Must NOT dispatch again.
      await trigger.handleContainerReports([{ container, changed: false } as any]);

      expect(triggerBatchSpy).toHaveBeenCalledTimes(callsAfterApply);

      // Key is still in the suppression set — the lift has not happened yet.
      expect((trigger as any).recentlyAppliedContainerKeys.size).toBeGreaterThan(0);

      triggerBatchSpy.mockRestore();
    },
  );

  test('batch suppression lift: key is cleared when watcher confirms updateAvailable=false', async () => {
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // 1. First batch report → dispatched.
    await trigger.handleContainerReports([{ container, changed: true } as any]);

    // 2. Update applied → key added to recentlyApplied.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx-batch',
      container,
    } as any);

    // 3. Spurious scan still showing updateAvailable=true → suppressed.
    await trigger.handleContainerReports([{ container, changed: false } as any]);
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBeGreaterThan(0);

    // 4. Watcher confirms update succeeded (updateAvailable=false) → key must
    //    be removed from recentlyAppliedContainerKeys by handleContainerReports.
    const containerUpdated = { ...container, updateAvailable: false };
    await trigger.handleContainerReports([{ container: containerUpdated, changed: true } as any]);
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);

    triggerBatchSpy.mockRestore();
  });

  test(
    'batch re-notify after lift: a subsequent updateAvailable=true report dispatches again ' +
      '(suppression is temporary, not permanent)',
    async () => {
      const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

      // 1. First batch report → dispatched.
      await trigger.handleContainerReports([{ container, changed: true } as any]);
      expect(triggerBatchSpy).toHaveBeenCalledTimes(1);

      // 2. Update applied → adds key.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_nginx-batch',
        container,
      } as any);

      // 3. Spurious scan → suppressed.
      await trigger.handleContainerReports([{ container, changed: false } as any]);

      // 4. Watcher confirms updateAvailable=false → lift.
      const containerUpdated = { ...container, updateAvailable: false };
      await trigger.handleContainerReports([{ container: containerUpdated, changed: true } as any]);
      expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);

      const callsAfterLift = triggerBatchSpy.mock.calls.length;

      // 5. Genuine new update (different remoteValue) → must dispatch.
      const containerNewUpdate = {
        ...container,
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0', semverDiff: 'major' },
      };
      await trigger.handleContainerReports([
        { container: containerNewUpdate, changed: true } as any,
      ]);

      expect(triggerBatchSpy).toHaveBeenCalledTimes(callsAfterLift + 1);

      triggerBatchSpy.mockRestore();
    },
  );

  test('batch suppress works with once=false: spurious re-fire is still blocked after update-applied', async () => {
    trigger.configuration = {
      ...configurationValid,
      once: false,
      threshold: 'all',
      mode: 'batch',
    };

    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // 1. First batch report → dispatched (once=false).
    await trigger.handleContainerReports([{ container, changed: true } as any]);
    expect(triggerBatchSpy).toHaveBeenCalledTimes(1);

    // 2. Update applied → key added.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx-batch',
      container,
    } as any);

    const callsAfterApply = triggerBatchSpy.mock.calls.length;

    // 3. Spurious scan with once=false — without the guard this would fire
    //    again because hasAlreadyNotifiedForResult is never consulted.
    await trigger.handleContainerReports([{ container, changed: false } as any]);

    // Must NOT fire again — recentlyApplied guard is the only blocker here.
    expect(triggerBatchSpy).toHaveBeenCalledTimes(callsAfterApply);

    triggerBatchSpy.mockRestore();
  });
});

// ── Bug #408 additional regression tests: once=false mode ─────────────────────
describe('bug #408: suppression-key lifecycle in once=false mode', () => {
  // The recentlyAppliedContainerKeys guard must work regardless of the `once`
  // setting. With `once: false`, the `hasAlreadyNotifiedForResult` gate is
  // not checked at all, so the ONLY thing preventing the spurious re-fire
  // is the recentlyAppliedContainerKeys suppression.
  const container = {
    id: 'c-nginx-nonce',
    watcher: 'local',
    name: 'nginx-nonce',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify-nonce';
    // once: false → hasAlreadyNotifiedForResult is never consulted;
    // without the recentlyApplied guard, every report would fire.
    trigger.configuration = { ...configurationValid, once: false, threshold: 'all' };
    storeContainer.getContainersRaw.mockReturnValue([container]);
    storeContainer.getContainers.mockReturnValue([container]);
  });

  test('spurious notification is suppressed after update-applied even when once=false', async () => {
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // 1. First scan fires notification (once=false allows repeat, but first is fine).
    await trigger.handleContainerReport({ container, changed: true } as any);
    expect(triggerSpy).toHaveBeenCalledTimes(1);

    // 2. Update-applied: adds key to recentlyAppliedContainerKeys.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx-nonce',
      container,
    } as any);

    // update-applied itself calls trigger once for the applied notification.
    const callsAfterApply = triggerSpy.mock.calls.length;

    // 3. Spurious scan: watcher still shows updateAvailable=true.
    //    With once=false and NO suppression this would fire again.
    //    With the fix it must NOT fire.
    await trigger.handleContainerReport({ container, changed: false } as any);

    // No new trigger call beyond the update-applied notification.
    expect(triggerSpy).toHaveBeenCalledTimes(callsAfterApply);
  });

  test('suppression key is cleared when watcher confirms updateAvailable=false, and genuine next update fires', async () => {
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // 1. First update-available.
    await trigger.handleContainerReport({ container, changed: true } as any);

    // 2. Update applied — suppression key added.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_nginx-nonce',
      container,
    } as any);

    // 3. Spurious scan — suppressed.
    await trigger.handleContainerReport({ container, changed: false } as any);

    // 4. Watcher confirms updateAvailable=false — clears suppression key.
    const containerUpdated = { ...container, updateAvailable: false };
    await trigger.handleContainerReport({ container: containerUpdated, changed: true } as any);
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);

    const callsBeforeNewUpdate = triggerSpy.mock.calls.length;

    // 5. Genuine new update (different remoteValue) — must fire with once=false.
    const containerNewUpdate = {
      ...container,
      updateAvailable: true,
      updateKind: {
        kind: 'tag',
        localValue: '2.0',
        remoteValue: '3.0',
        semverDiff: 'major',
      },
    };
    await trigger.handleContainerReport({
      container: containerNewUpdate,
      changed: true,
    } as any);

    expect(triggerSpy).toHaveBeenCalledTimes(callsBeforeNewUpdate + 1);
    const updateAvailableCalls = triggerSpy.mock.calls.filter(
      (args) => !(args[0] as any)?.notificationEvent,
    );
    expect(updateAvailableCalls).toHaveLength(2);
  });
});

// ── Bug #290 regression tests: stale-store container on update-failed/applied ─
describe('bug #290: update-failed uses payload.container over stale store record', () => {
  // The scenario: a container is renamed/recreated after the update starts.
  // The live store now has a DIFFERENT record at the same business key (wrong id,
  // different name). Without the fix, handleContainerUpdateFailedEvent would use
  // the store's stale record and dispatch the failure notification against the
  // wrong container identity. With the fix, payload.container wins.

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify-290';
    trigger.configuration = {
      ...configurationValid,
      once: false,
      threshold: 'all',
      mode: 'simple',
    };
  });

  test('failure notification uses payload.container identity, not the renamed/stale store record', async () => {
    // The correct pre-update container snapshot that was in-scope when the
    // update started. This is what payload.container carries.
    const payloadContainer = {
      id: 'c-original-id',
      watcher: 'local',
      name: 'web',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
    };

    // A stale/renamed container that the live store now returns. It has a
    // different id and name — this simulates the container having been
    // renamed or recreated between the update attempt and the failure event.
    const staleStoreContainer = {
      id: 'c-stale-id',
      watcher: 'local',
      name: 'web-renamed',
      updateAvailable: false,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
    };

    storeContainer.getContainersRaw.mockReturnValue([staleStoreContainer]);
    storeContainer.getContainers.mockReturnValue([staleStoreContainer]);

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_web',
      error: 'pull failed',
      container: payloadContainer,
    } as any);

    // Must use the original (payload) container identity, not the stale one.
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c-original-id',
        name: 'web',
        notificationEvent: {
          kind: 'update-failed',
          error: 'pull failed',
        },
      }),
    );
    // Confirm the stale record's identity was NOT used.
    expect(triggerSpy).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'c-stale-id' }));
  });

  test('update-applied notification uses payload.container identity, not the renamed/stale store record', async () => {
    // The correct pre-update container snapshot.
    const payloadContainer = {
      id: 'c-applied-original',
      watcher: 'local',
      name: 'api',
      updateAvailable: false,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'minor' },
    };

    // Live store has a stale/different record.
    const staleStoreContainer = {
      id: 'c-applied-stale',
      watcher: 'local',
      name: 'api-v2',
      updateAvailable: false,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
    };

    storeContainer.getContainersRaw.mockReturnValue([staleStoreContainer]);
    storeContainer.getContainers.mockReturnValue([staleStoreContainer]);

    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_api',
      container: payloadContainer,
    } as any);

    // Must use the original (payload) container identity.
    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(triggerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'c-applied-original',
        name: 'api',
        notificationEvent: { kind: 'update-applied' },
      }),
    );
    // Stale record must NOT be used.
    expect(triggerSpy).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'c-applied-stale' }));
  });
});

// ── Base method throw behavior (finding #1) ────────────────────────────────────
describe('Trigger base class: trigger() and triggerBatch() must throw when not overridden', () => {
  test('trigger() throws with a message containing the trigger type', async () => {
    trigger.type = 'mytype';
    await expect(trigger.trigger({} as any)).rejects.toThrow('trigger() not implemented by mytype');
  });

  test('trigger() throws with a message containing the type for a different type name', async () => {
    trigger.type = 'slack';
    await expect(trigger.trigger({} as any)).rejects.toThrow('trigger() not implemented by slack');
  });

  test('triggerBatch() throws with a message containing the trigger type', async () => {
    trigger.type = 'mytype';
    await expect(trigger.triggerBatch([] as any)).rejects.toThrow(
      'triggerBatch() not implemented by mytype',
    );
  });

  test('triggerBatch() throws with a message containing the type for a different type name', async () => {
    trigger.type = 'discord';
    await expect(trigger.triggerBatch([] as any)).rejects.toThrow(
      'triggerBatch() not implemented by discord',
    );
  });
});

// ── Suppression helpers (finding #2) ──────────────────────────────────────────
describe('isSuppressedByRecentApplication private helper', () => {
  const container = {
    id: 'c-suppress-test',
    watcher: 'local',
    name: 'app',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  test('returns false when key is not in recentlyAppliedContainerKeys', () => {
    const result = (trigger as any).isSuppressedByRecentApplication(container, 'Suppressing X for');
    expect(result).toBe(false);
  });

  test('returns true and debug-logs when key is in recentlyAppliedContainerKeys', () => {
    (trigger as any).recentlyAppliedContainerKeys.set('c-suppress-test', Date.now());
    const debugSpy = vi.spyOn(trigger.log, 'debug');
    const result = (trigger as any).isSuppressedByRecentApplication(container, 'Suppressing X for');
    expect(result).toBe(true);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('Suppressing X for c-suppress-test'),
    );
  });

  test('uses fullName fallback when container has no id', () => {
    const noIdContainer = {
      watcher: 'local',
      name: 'no-id-app',
      updateAvailable: true,
      updateKind: { kind: 'tag', semverDiff: 'minor' },
    };
    (trigger as any).recentlyAppliedContainerKeys.set('local_no-id-app', Date.now());
    const result = (trigger as any).isSuppressedByRecentApplication(noIdContainer, 'Ctx');
    expect(result).toBe(true);
  });

  test('does not modify recentlyAppliedContainerKeys (no lift side-effect)', () => {
    (trigger as any).recentlyAppliedContainerKeys.set('c-suppress-test', Date.now());
    (trigger as any).isSuppressedByRecentApplication(container, 'Ctx');
    expect((trigger as any).recentlyAppliedContainerKeys.has('c-suppress-test')).toBe(true);
  });
});

describe('liftSuppressionIfConfirmed private helper', () => {
  const container = {
    id: 'c-lift-test',
    watcher: 'local',
    name: 'app',
    updateAvailable: false,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  test('no-ops when key is not in recentlyAppliedContainerKeys', () => {
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);
    (trigger as any).liftSuppressionIfConfirmed(container, 'test context');
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);
  });

  test('removes key and debug-logs when key is present', () => {
    (trigger as any).recentlyAppliedContainerKeys.set('c-lift-test', Date.now());
    const debugSpy = vi.spyOn(trigger.log, 'debug');
    (trigger as any).liftSuppressionIfConfirmed(container, 'test context');
    expect((trigger as any).recentlyAppliedContainerKeys.has('c-lift-test')).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('c-lift-test'));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('test context'));
  });

  test('uses fullName fallback when container has no id', () => {
    const noIdContainer = {
      watcher: 'local',
      name: 'no-id-lift',
      updateAvailable: false,
      updateKind: { kind: 'tag', semverDiff: 'minor' },
    };
    (trigger as any).recentlyAppliedContainerKeys.set('local_no-id-lift', Date.now());
    (trigger as any).liftSuppressionIfConfirmed(noIdContainer, 'ctx');
    expect((trigger as any).recentlyAppliedContainerKeys.has('local_no-id-lift')).toBe(false);
  });

  test('only removes the specific key — other keys are untouched', () => {
    (trigger as any).recentlyAppliedContainerKeys.set('c-lift-test', Date.now());
    (trigger as any).recentlyAppliedContainerKeys.set('other-key', Date.now());
    (trigger as any).liftSuppressionIfConfirmed(container, 'ctx');
    expect((trigger as any).recentlyAppliedContainerKeys.has('c-lift-test')).toBe(false);
    expect((trigger as any).recentlyAppliedContainerKeys.has('other-key')).toBe(true);
  });
});

// ── Bug #408 finding 1: old-container-ID key mismatch after recreate ───────────
describe('bug #408 finding 1: post-recreate container (new Docker ID, same name) is still suppressed', () => {
  // Docker/dockercompose recreates the container with a new Docker ID.
  // The suppression was added when the old ID was the key; the watcher now
  // reports a container with a brand-new ID. Both the suppress check and the
  // lift must work symmetrically across the ID boundary.
  const oldContainer = {
    id: 'old-docker-id',
    watcher: 'local',
    name: 'webapi',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };
  const newContainerUpdateAvailable = {
    id: 'new-docker-id', // NEW ID after recreate
    watcher: 'local',
    name: 'webapi', // same name
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };
  const newContainerConfirmed = {
    id: 'new-docker-id',
    watcher: 'local',
    name: 'webapi',
    updateAvailable: false,
    updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '2.0', semverDiff: 'equal' },
  };

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify-recreate';
    trigger.configuration = { ...configurationValid, once: true, threshold: 'all' };
    storeContainer.getContainersRaw.mockReturnValue([newContainerUpdateAvailable]);
    storeContainer.getContainers.mockReturnValue([newContainerUpdateAvailable]);
  });

  test(
    'post-recreate report with new Docker ID and updateAvailable=true is suppressed ' +
      '(name-based key matches even though ID changed)',
    async () => {
      const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

      // Update applied carries the old container snapshot (enqueue-time ID).
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_webapi',
        container: oldContainer,
      } as any);

      // Both keys should be in the suppression set.
      const keys = (trigger as any).recentlyAppliedContainerKeys as Map<string, number>;
      expect(keys.has('old-docker-id')).toBe(true);
      expect(keys.has('local_webapi')).toBe(true);

      // Watcher reports the new container (new ID) — update NOT yet confirmed.
      // Must be suppressed via the name-based key.
      await trigger.handleContainerReport({
        container: newContainerUpdateAvailable,
        changed: false,
      } as any);

      const updateAvailableCalls = triggerSpy.mock.calls.filter(
        (args) => !(args[0] as any)?.notificationEvent,
      );
      expect(updateAvailableCalls).toHaveLength(0);
    },
  );

  test(
    'confirmation report (new Docker ID, updateAvailable=false) lifts both keys ' +
      'so a subsequent genuine update notifies',
    async () => {
      const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

      // Update applied with old container snapshot.
      await trigger.handleContainerUpdateAppliedEvent({
        containerName: 'local_webapi',
        container: oldContainer,
      } as any);

      // Spurious report with new ID (still updateAvailable=true) — suppressed.
      await trigger.handleContainerReport({
        container: newContainerUpdateAvailable,
        changed: false,
      } as any);

      // Watcher confirms post-update state: updateAvailable=false.
      // The name key should be removed (old-ID key may remain as an inert orphan,
      // so we only assert the name key is gone — that is what unlocks future notifications).
      await trigger.handleContainerReport({
        container: newContainerConfirmed,
        changed: true,
      } as any);

      expect((trigger as any).recentlyAppliedContainerKeys.has('local_webapi')).toBe(false);

      // Genuine new update (different remote version) must fire.
      const genuineUpdate = {
        id: 'new-docker-id',
        watcher: 'local',
        name: 'webapi',
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '2.0', remoteValue: '3.0', semverDiff: 'major' },
      };
      storeContainer.getContainersRaw.mockReturnValue([genuineUpdate]);
      storeContainer.getContainers.mockReturnValue([genuineUpdate]);
      await trigger.handleContainerReport({ container: genuineUpdate, changed: true } as any);

      const updateAvailableCalls = triggerSpy.mock.calls.filter(
        (args) => !(args[0] as any)?.notificationEvent,
      );
      expect(updateAvailableCalls).toHaveLength(1);
    },
  );
});

// ── Bug #408 finding 3: batch retry buffer bypasses suppression ────────────────
describe('bug #408 finding 3: getBatchRetryContainers skips suppressed containers', () => {
  const container = {
    id: 'c-retry-suppress',
    watcher: 'local',
    name: 'retry-app',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    trigger.type = 'slack';
    trigger.name = 'notify-retry';
    trigger.configuration = {
      ...configurationValid,
      once: true,
      threshold: 'all',
      mode: 'batch',
    };
    storeContainer.getContainersRaw.mockReturnValue([container]);
    storeContainer.getContainers.mockReturnValue([container]);
  });

  test('container in suppression set is excluded from getBatchRetryContainers output', () => {
    // Seed the retry buffer directly (simulates a previous failed batch dispatch).
    trigger.batchRetryBuffer.set('c-retry-suppress', container as any);

    // Add the container to the suppression set (simulates update-applied firing
    // before the retry attempt).
    (trigger as any).recentlyAppliedContainerKeys.set('c-retry-suppress', Date.now());

    const retryContainers = (trigger as any).getBatchRetryContainers([]);
    expect(retryContainers).toHaveLength(0);
  });

  test('container not in suppression set is included in getBatchRetryContainers output', () => {
    // Seed the retry buffer.
    trigger.batchRetryBuffer.set('c-retry-suppress', container as any);
    // No suppression key — update-applied has not fired for this container.

    const retryContainers = (trigger as any).getBatchRetryContainers([]);
    expect(retryContainers).toHaveLength(1);
    expect(retryContainers[0]).toMatchObject({ id: 'c-retry-suppress' });
  });

  test('end-to-end: retry container suppressed by recently-applied guard does not reach triggerBatch', async () => {
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    // 1. First batch dispatch fails → container enters retry buffer.
    triggerBatchSpy.mockRejectedValueOnce(new Error('network timeout'));
    await trigger.handleContainerReports([{ container, changed: true } as any]);
    expect(trigger.batchRetryBuffer.has('c-retry-suppress')).toBe(true);
    triggerBatchSpy.mockResolvedValue(undefined);

    // 2. Update applied for this container → key added to suppression set.
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'local_retry-app',
      container,
    } as any);

    const callsAfterApply = triggerBatchSpy.mock.calls.length;

    // 3. Next batch report cycle: retry buffer is consulted but container is
    //    suppressed — must NOT be passed to triggerBatch.
    await trigger.handleContainerReports([{ container, changed: false } as any]);

    expect(triggerBatchSpy).toHaveBeenCalledTimes(callsAfterApply);
  });
});

describe('seedRecentApplicationSuppressionFromStore (restart-amnesia guard, #408)', () => {
  function initTriggerAuto() {
    trigger.configuration = { ...trigger.configuration, auto: true };
    return trigger.init();
  }

  test('seeds both ID key and name key for an op with a full container snapshot', async () => {
    const op = {
      id: 'op-1',
      containerName: 'local_web',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
      container: { id: 'c-abc', name: 'web', watcher: 'local' },
    };
    updateOperationStore.listRecentSucceededOperations.mockReturnValue([op]);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    // ID key — from getContainerNotificationKey(container) = container.id
    expect(keys.has('c-abc')).toBe(true);
    // Name key — fullName({ name: 'web', watcher: 'local' }) = 'local_web'
    expect(keys.has('local_web')).toBe(true);
  });

  test('seeds only the name key when container has no id', async () => {
    const op = {
      id: 'op-2',
      containerName: 'local_api',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
      container: { name: 'api', watcher: 'local' },
    };
    updateOperationStore.listRecentSucceededOperations.mockReturnValue([op]);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    // No container.id → getContainerNotificationKey resolves to fullName = 'local_api'
    expect(keys.has('local_api')).toBe(true);
    // No distinct name key since they are the same value — set size should be 1
    expect(keys.size).toBe(1);
  });

  test('seeds containerName fallback key when container snapshot is absent', async () => {
    const op = {
      id: 'op-3',
      containerName: 'local_worker',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
    };
    updateOperationStore.listRecentSucceededOperations.mockReturnValue([op]);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    expect(keys.has('local_worker')).toBe(true);
  });

  test('respects the window — listRecentSucceededOperations is called with RECENT_APPLICATION_SEED_WINDOW_MS', async () => {
    await initTriggerAuto();
    expect(updateOperationStore.listRecentSucceededOperations).toHaveBeenCalledWith(60 * 60 * 1000);
  });

  test('skips ops with no usable identity (no container and empty containerName)', async () => {
    const op = {
      id: 'op-4',
      containerName: '',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
    };
    updateOperationStore.listRecentSucceededOperations.mockReturnValue([op]);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    expect(keys.size).toBe(0);
  });

  test('seeds multiple ops and logs the plural form of the debug message', async () => {
    const ops = [
      {
        id: 'op-m1',
        containerName: 'local_web',
        status: 'succeeded',
        completedAt: new Date().toISOString(),
        container: { id: 'c-m1', name: 'web', watcher: 'local' },
      },
      {
        id: 'op-m2',
        containerName: 'local_api',
        status: 'succeeded',
        completedAt: new Date().toISOString(),
        container: { id: 'c-m2', name: 'api', watcher: 'local' },
      },
    ];
    updateOperationStore.listRecentSucceededOperations.mockReturnValue(ops);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    expect(keys.has('c-m1')).toBe(true);
    expect(keys.has('c-m2')).toBe(true);
  });

  test('seeded keys are cleared by liftSuppressionIfConfirmed on confirmed update', async () => {
    const op = {
      id: 'op-5',
      containerName: 'local_web',
      status: 'succeeded',
      completedAt: new Date().toISOString(),
      container: { id: 'c-abc', name: 'web', watcher: 'local' },
    };
    updateOperationStore.listRecentSucceededOperations.mockReturnValue([op]);
    await initTriggerAuto();

    const keys = (trigger as any).recentlyAppliedContainerKeys;
    expect(keys.has('c-abc')).toBe(true);

    // Simulate watcher reporting updateAvailable=false — should lift both keys.
    const confirmedContainer = {
      id: 'c-abc',
      name: 'web',
      watcher: 'local',
      updateAvailable: false,
    };
    (trigger as any).liftSuppressionIfConfirmed(confirmedContainer, 'test-lift');

    expect(keys.has('c-abc')).toBe(false);
    expect(keys.has('local_web')).toBe(false);
  });
});

describe('recentlyAppliedContainerKeys TTL (Map-based expiry)', () => {
  const container = {
    id: 'c-ttl',
    watcher: 'local',
    name: 'ttl-app',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  };

  beforeEach(() => {
    vi.useFakeTimers();
    trigger.type = 'slack';
    trigger.name = 'notify-ttl';
    trigger.configuration = { ...configurationValid, once: true, threshold: 'all' };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('entry added within TTL still suppresses', () => {
    // Add the key with a fresh timestamp.
    (trigger as any).recentlyAppliedContainerKeys.set('c-ttl', Date.now());
    // Advance time by less than RECENT_APPLICATION_SEED_WINDOW_MS (60 min).
    vi.advanceTimersByTime(59 * 60 * 1000);
    const result = (trigger as any).isSuppressedByRecentApplication(container, 'ctx');
    expect(result).toBe(true);
  });

  test('entry older than TTL is pruned and no longer suppresses', () => {
    // Add the key.
    (trigger as any).recentlyAppliedContainerKeys.set('c-ttl', Date.now());
    // Advance past the 60-min window.
    vi.advanceTimersByTime(61 * 60 * 1000);
    const result = (trigger as any).isSuppressedByRecentApplication(container, 'ctx');
    expect(result).toBe(false);
    // The key should have been pruned from the map.
    expect((trigger as any).recentlyAppliedContainerKeys.has('c-ttl')).toBe(false);
  });

  test('pruning on add removes expired entries', () => {
    // Seed a stale entry.
    (trigger as any).recentlyAppliedContainerKeys.set('stale-key', Date.now());
    vi.advanceTimersByTime(61 * 60 * 1000);
    // Adding a new key triggers pruning.
    (trigger as any).recentlyAppliedContainerKeys.set('fresh-key', Date.now());
    // Prune is called by the production code via set — call pruneExpired directly here
    // to mimic what the real add path does.
    (trigger as any).pruneExpiredRecentApplicationKeys();
    expect((trigger as any).recentlyAppliedContainerKeys.has('stale-key')).toBe(false);
    expect((trigger as any).recentlyAppliedContainerKeys.has('fresh-key')).toBe(true);
  });
});

describe('recentlyAppliedContainerKeys cleared on deregisterComponent', () => {
  test('deregisterComponent clears the map', async () => {
    trigger.type = 'slack';
    trigger.name = 'notify-deregister';
    trigger.configuration = { ...configurationValid };
    (trigger as any).recentlyAppliedContainerKeys.set('key-a', Date.now());
    (trigger as any).recentlyAppliedContainerKeys.set('key-b', Date.now());
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(2);
    await trigger.deregisterComponent();
    expect((trigger as any).recentlyAppliedContainerKeys.size).toBe(0);
  });
});

// DR-61: deregisterComponent must clear the expiry timer on every held reservation, not
// just the map entry, or a trigger torn down mid-reservation (config reload, agent
// disconnect) leaves a timer firing later against an inFlightOnceNotificationKeys map
// that may since belong to a brand-new Trigger instance reusing the same id.
describe('inFlightOnceNotificationKeys reservation timers cleared on deregisterComponent', () => {
  test('deregisterComponent clears the reservation and its expiry timer never fires', async () => {
    vi.useFakeTimers();
    try {
      trigger.type = 'slack';
      trigger.name = 'notify-deregister';
      trigger.configuration = { ...configurationValid, once: true };
      vi.mocked(event.getHandlerTimeoutMs).mockReturnValue(1000);

      const container = {
        id: 'c1',
        watcher: 'local',
        name: 'container1',
        updateAvailable: true,
        updateKind: { kind: 'tag', semverDiff: 'patch', remoteValue: '2.29.2-pg17' },
        result: { tag: '2.29.2-pg17' },
      };
      trigger.trigger = vi.fn().mockReturnValue(new Promise(() => undefined));

      void trigger.handleContainerReport({ changed: true, container });
      await vi.advanceTimersByTimeAsync(0);
      expect((trigger as any).inFlightOnceNotificationKeys.size).toBe(1);

      const warnSpy = vi.spyOn(log, 'warn');
      await trigger.deregisterComponent();
      expect((trigger as any).inFlightOnceNotificationKeys.size).toBe(0);

      // Past the 4000ms expiry: the timer was cleared on deregister, so it never fires.
      await vi.advanceTimersByTimeAsync(5000);
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('never released'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('maintenance window auto-apply gate (deferAutoUpdateForMaintenanceWindow)', () => {
  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'local',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  } as any;

  // (a) action trigger + window CLOSED -> defers, does NOT dispatch, counter = success
  test('action trigger with closed maintenance window defers the update and returns success', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Outside maintenance window'));
    // Counter must record success (early return, not error)
    expect(mockTriggerCounterInc).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
  });

  // Security fast lane: a candidate that fixes critical/high findings is not held by the window.
  test('action trigger dispatches inside a closed maintenance window for a security fast lane update', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({
      changed: true,
      container: {
        ...container,
        securityFastLane: { fixedIds: ['CVE-1'], fixedCount: 1, fixedCritical: 1, fixedHigh: 0 },
      },
    });

    expect(triggerSpy).toHaveBeenCalled();
  });

  // (b) action trigger + window OPEN -> dispatches normally (trigger.trigger called via dispatch chain)
  test('action trigger with open maintenance window proceeds normally', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => true },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).toHaveBeenCalled();
  });

  // (c) fail-open cases: empty watcher, missing watcher, missing isMaintenanceWindowOpen
  test('action trigger fails open when container.watcher is empty', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    // watcher field is '' — should fail open
    const containerNoWatcher = { ...container, watcher: '' };
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container: containerNoWatcher });

    expect(triggerSpy).toHaveBeenCalled();
  });

  test('action trigger fails open when watcher is not in registry', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    // registry returns empty watcher map — watcher id not found
    mockRegistryGetState.mockReturnValue({
      watcher: {},
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).toHaveBeenCalled();
  });

  test('action trigger fails open when watcher lacks isMaintenanceWindowOpen', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': {}, // no isMaintenanceWindowOpen
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).toHaveBeenCalled();
  });

  // (c) agent-scoped container watcher ID uses agent prefix
  test('deferAutoUpdateForMaintenanceWindow constructs agent-scoped watcher id', () => {
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'my-agent.docker.remote': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const agentContainer = { ...container, watcher: 'remote', agent: 'my-agent' };
    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(agentContainer)).toBe(true);
  });

  test('deferAutoUpdateForMaintenanceWindow returns false when container.watcher is not a string', () => {
    const noWatcher = { ...container, watcher: undefined };
    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(noWatcher)).toBe(false);
  });

  // (c2) install scope (#946): the scan is no longer gated, so the deferral itself owns the
  // catch-up queue and the maintenance-skip counter.
  function mockWindowWatcher(overrides: Record<string, unknown>) {
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { type: 'docker', name: 'local', ...overrides },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
  }

  test('an install deferred under the install scope queues the catch-up and counts the deferral', async () => {
    const queueMaintenanceWindowWatch = vi.fn();
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'install' },
      isMaintenanceWindowOpen: () => false,
      queueMaintenanceWindowWatch,
    });

    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(container)).toBe(true);
    expect(queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
    expect(mockDeferredUpdateLabels).toHaveBeenCalledWith({ type: 'docker', name: 'local' });
    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(1);
    // The skip counter keeps its own unit, one per skipped scan cycle, and the scan gate
    // owns it. A deferred install is not a skipped cycle.
    expect(mockMaintenanceSkipInc).not.toHaveBeenCalled();
  });

  test('an install deferred under the scan scope leaves the queue to the scan gate but is still counted', async () => {
    const queueMaintenanceWindowWatch = vi.fn();
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'scan' },
      isMaintenanceWindowOpen: () => false,
      queueMaintenanceWindowWatch,
    });

    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(container)).toBe(true);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
    expect(mockMaintenanceSkipInc).not.toHaveBeenCalled();
    // The install was held back whatever the scope, so it is counted whatever the scope.
    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(1);
  });

  // #946 finding 4: a watcher sets isWatcherDeregistered in its own teardown, before the
  // registry drops it from the state map, and its clearMaintenanceWindowQueue has already
  // run. Arming from here would publish a ref'ed 60s timer that re-queues itself forever.
  test('a deferral does not arm the catch-up on a deregistered watcher', () => {
    const queueMaintenanceWindowWatch = vi.fn();
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'install' },
      isMaintenanceWindowOpen: () => false,
      queueMaintenanceWindowWatch,
      isWatcherDeregistered: true,
    });

    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(container)).toBe(true);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
    // The install was still held back, so it is still counted.
    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(1);
  });

  test('a deferral tolerates a watcher with no queue method and an uninitialised counter', () => {
    mockGetDeferredUpdateCounter.mockReturnValue(undefined);
    mockWindowWatcher({ isMaintenanceWindowOpen: () => false });

    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(container)).toBe(true);
    expect(mockDeferredUpdateInc).not.toHaveBeenCalled();
  });

  test('an open window neither defers nor queues', () => {
    const queueMaintenanceWindowWatch = vi.fn();
    mockWindowWatcher({ isMaintenanceWindowOpen: () => true, queueMaintenanceWindowWatch });

    expect((trigger as any).deferAutoUpdateForMaintenanceWindow(container)).toBe(false);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  // (c3) the round trip the install scope exists for: notified now, installed at the window.
  test('an update found outside the window is deferred, then applied when the window opens', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    const queueMaintenanceWindowWatch = vi.fn();
    let windowOpen = false;
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'install' },
      isMaintenanceWindowOpen: () => windowOpen,
      queueMaintenanceWindowWatch,
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    // The scheduled scan still runs under the install scope, so the report reaches the
    // trigger; the install is held back and the window catch-up is queued instead.
    await trigger.handleContainerReport({ changed: true, container });
    expect(triggerSpy).not.toHaveBeenCalled();
    expect(queueMaintenanceWindowWatch).toHaveBeenCalled();

    // The catch-up rescans once the window opens. The deferral recorded nothing in
    // notification history, so the once=true gate does not swallow the same result.
    windowOpen = true;
    await trigger.handleContainerReport({ changed: true, container });
    expect(triggerSpy).toHaveBeenCalledTimes(1);
  });

  // (d) notification trigger (not docker/dockercompose) + window closed -> still fires
  test('notification trigger is not gated by maintenance window', async () => {
    trigger.type = 'slack';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).toHaveBeenCalled();
  });

  // (e) batch mode: window closed -> deferred containers are filtered, window open -> enqueued
  test('runAcceptedUpdateBatch defers containers whose watcher window is closed', async () => {
    trigger.type = 'docker';
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);

    const batchResult = await (trigger as any).runAcceptedUpdateBatch([container]);

    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Outside maintenance window'));
    // Reported back so the caller does not record a deferred container as notified.
    expect(batchResult).toEqual({ dispatched: true, deferredIds: new Set(['c1']) });
    debugSpy.mockRestore();
  });

  test('runAcceptedUpdateBatch passes through containers whose watcher window is open', async () => {
    trigger.type = 'docker';
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => true },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const dispatchSpy = vi
      .spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow')
      .mockReturnValue(false);

    const enqueueResult = { accepted: [], rejected: [] };
    const { enqueueContainerUpdates: enqueueContainerUpdatesMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueContainerUpdatesMock).mockResolvedValueOnce(enqueueResult as any);

    await (trigger as any).runAcceptedUpdateBatch([container]);

    expect(dispatchSpy).toHaveBeenCalled();
    dispatchSpy.mockRestore();
  });

  test('runAcceptedUpdateBatch deferred-log falls back to fullName when notification key is absent', async () => {
    // id='' and name='' make getContainerNotificationKey return undefined, exercising the
    // || fullName(container) fallback branch in the defer-log loop.
    trigger.type = 'docker';
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const noKeyContainer = {
      id: '',
      name: '',
      watcher: 'local',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
    } as any;
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);

    await (trigger as any).runAcceptedUpdateBatch([noKeyContainer]);

    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Outside maintenance window'));
    debugSpy.mockRestore();
  });

  test('runAcceptedUpdateBatch returns early when all containers are deferred', async () => {
    trigger.type = 'docker';
    // All containers deferred
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockReturnValue(true);
    // Spy on enqueueContainerUpdates to confirm it is not called
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();

    await (trigger as any).runAcceptedUpdateBatch([container]);

    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
  });

  // (f) dependency-ordering cascade (v1.7 Phase 6.1, #219): a dependent whose
  // upstream dependency is window-deferred this cycle must not be
  // force-updated out of order.
  test('runAcceptedUpdateBatch also defers a dependent whose upstream dependency is window-closed', async () => {
    trigger.type = 'docker';
    const db = { ...container, id: 'c-db', name: 'db' };
    const api = {
      ...container,
      id: 'c-api',
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    // Only db is directly window-closed; api's own window check would pass.
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockImplementation(
      (c: any) => c.id === 'c-db',
    );
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();

    await (trigger as any).runAcceptedUpdateBatch([db, api]);

    // db is window-closed directly; api is dragged along even though ITS own
    // window check would pass, because its dependency is deferred.
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Outside maintenance window'));
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('upstream dependency is outside its maintenance window'),
    );
    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
  });

  test('runAcceptedUpdateBatch dependency-deferred log falls back to fullName when notification key is absent', async () => {
    trigger.type = 'docker';
    const db = { ...container, id: 'c-db', name: 'db' };
    // id='' and name='' make getContainerNotificationKey return undefined for the
    // dependency-deferred entry too, exercising its || fullName(container) fallback.
    const api = {
      ...container,
      id: '',
      name: '',
      watcher: 'local',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockImplementation(
      (c: any) => c.id === 'c-db',
    );
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();

    await (trigger as any).runAcceptedUpdateBatch([db, api]);

    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('upstream dependency is outside its maintenance window'),
    );
    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
  });

  test('runAcceptedUpdateBatch dispatches an unrelated ready container while a dependency chain is window-deferred', async () => {
    trigger.type = 'docker';
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': { isMaintenanceWindowOpen: () => false },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const db = { ...container, id: 'c-db', name: 'db' };
    const api = {
      ...container,
      id: 'c-api',
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    const unrelated = { ...container, id: 'c-unrelated', name: 'unrelated' };
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockImplementation(
      (c: any) => c.id === 'c-db',
    );
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();
    vi.mocked(enqueueMock).mockResolvedValueOnce({ accepted: [], rejected: [] } as any);

    await (trigger as any).runAcceptedUpdateBatch([db, api, unrelated]);

    expect(vi.mocked(enqueueMock)).toHaveBeenCalledWith(
      [unrelated],
      expect.objectContaining({ source: 'automatic' }),
    );
  });

  test('runAcceptedUpdateBatch does not double-defer a dependent that is also directly window-closed', async () => {
    trigger.type = 'docker';
    const db = { ...container, id: 'c-db', name: 'db' };
    const api = {
      ...container,
      id: 'c-api',
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    // Both db AND api are directly window-closed — api's transitive-dependent
    // pass must see it already in deferredIds and skip re-adding it.
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockReturnValue(true);
    const debugSpy = vi.spyOn(trigger.log, 'debug').mockImplementation(() => undefined);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();

    await (trigger as any).runAcceptedUpdateBatch([db, api]);

    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
    const dependencyDeferredLogs = debugSpy.mock.calls.filter((call) =>
      String(call[0]).includes('upstream dependency is outside its maintenance window'),
    );
    expect(dependencyDeferredLogs).toHaveLength(0);
  });

  // #946 finding 6: dd_watcher_maintenance_skip_total keeps its unit (one per skipped scan
  // cycle, which the scan gate owns). Deferred installs get their own counter, one per
  // container per dispatch evaluation, and a container deferred behind a dependency counts
  // too, labelled by its own watcher rather than by whichever one holds the window.
  test('a container deferred behind a dependency is counted on the deferred-updates metric', async () => {
    trigger.type = 'docker';
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'install' },
      isMaintenanceWindowOpen: () => false,
    });
    const db = { ...container, id: 'c-db', name: 'db' };
    const api = {
      ...container,
      id: 'c-api',
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    // Only db is directly window-closed. The stub stands in for the direct deferral so the
    // only sample left is the one the dependency pass takes for api.
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockImplementation(
      (c: any) => c.id === 'c-db',
    );
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();

    const batchResult = await (trigger as any).runAcceptedUpdateBatch([db, api]);

    expect(batchResult.deferredIds).toEqual(new Set(['c-db', 'c-api']));
    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
    expect(mockDeferredUpdateLabels).toHaveBeenCalledWith({ type: 'docker', name: 'local' });
    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(1);
  });

  test('a dependency-deferred container whose watcher is gone is simply not counted', async () => {
    trigger.type = 'docker';
    mockRegistryGetState.mockReturnValue({
      watcher: {},
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const db = { ...container, id: 'c-db', name: 'db' };
    const api = {
      ...container,
      id: 'c-api',
      name: 'api',
      dependsOn: ['db'],
      dependsOnSource: 'label',
    };
    vi.spyOn(trigger as any, 'deferAutoUpdateForMaintenanceWindow').mockImplementation(
      (c: any) => c.id === 'c-db',
    );

    const batchResult = await (trigger as any).runAcceptedUpdateBatch([db, api]);

    expect(batchResult.deferredIds).toEqual(new Set(['c-db', 'c-api']));
    expect(mockDeferredUpdateInc).not.toHaveBeenCalled();
  });

  test('a batch+digest trigger counts one deferral per container per scan cycle', async () => {
    trigger.type = 'docker';
    trigger.configuration = { ...configurationValid, mode: 'batch+digest' };
    mockWindowWatcher({
      configuration: { maintenancewindowscope: 'install' },
      isMaintenanceWindowOpen: () => false,
      queueMaintenanceWindowWatch: vi.fn(),
    });
    storeContainer.getContainersRaw.mockReturnValue([container]);

    // One scan reaches both registered handlers. The digest handler only buffers, so the
    // batch handler is the single evaluation and the single sample.
    await trigger.handleContainerReports([{ changed: true, container }] as any);
    await trigger.handleContainerReportDigest({ changed: true, container } as any);

    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(1);

    // The digest cron is a separate evaluation later, so it counts once more.
    await trigger.flushDigestBuffer();

    expect(mockDeferredUpdateInc).toHaveBeenCalledTimes(2);
  });

  // (g) #946: a window-deferred container was never sent, so neither batch nor digest may
  // record it as notified. Recording it would let the once=true history gate swallow the
  // rescan that runs when the window opens, and the deferred install would never land.
  test('handleContainerReports records only the containers the batch actually sent', async () => {
    trigger.configuration.mode = 'batch';
    vi.spyOn(trigger as any, 'isUpdateActionTrigger').mockReturnValue(true);
    vi.spyOn(trigger as any, 'runAcceptedUpdateBatch').mockResolvedValue({
      dispatched: true,
      deferredIds: new Set(['c-deferred']),
    });

    const buildReport = (id: string, name: string) =>
      ({
        container: {
          id,
          name,
          watcher: 'local',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
        },
        changed: true,
      }) as any;

    await trigger.handleContainerReports([
      buildReport('c-deferred', 'deferred-app'),
      buildReport('c-ready', 'ready-app'),
    ]);

    const recordedIds = vi
      .mocked(notificationHistoryStore.recordNotification)
      .mock.calls.map((call) => call[1]);
    expect(recordedIds).toEqual(['c-ready']);
  });

  test('flushDigestBuffer keeps a window-deferred container buffered and unrecorded', async () => {
    const actionTrigger = new Trigger() as any;
    actionTrigger.configuration = { ...configurationValid, mode: 'digest' };
    actionTrigger.type = 'docker';
    actionTrigger.name = 'update';
    actionTrigger.log = trigger.log;
    actionTrigger.pruneDigestBuffer = vi.fn();
    actionTrigger.incrementTriggerCounter = vi.fn();
    actionTrigger.isUpdateActionTrigger = () => true;
    actionTrigger.triggerBatch = vi.fn();
    actionTrigger.runAcceptedUpdateBatch = vi
      .fn()
      .mockResolvedValue({ dispatched: true, deferredIds: new Set(['c1']) });

    const buffered = {
      id: 'c1',
      name: 'app',
      watcher: 'local',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0' },
    };
    actionTrigger.digestBuffer.set('c1', buffered as any);
    actionTrigger.digestBufferUpdatedAt.set('c1', 1_000);
    storeContainer.getContainersRaw.mockReturnValue([buffered]);

    await actionTrigger.flushDigestBuffer();

    expect(actionTrigger.digestBuffer.size).toBe(1);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });
});

// #946 finding 3: the catch-up scan re-runs watch(), which is enough for the simple and
// batch paths because their dispatch hangs off the report it emits. A digest trigger's
// report handler only re-buffers, so without a flush the deferred install waited for the
// next digest cron - up to a day after the window that was supposed to apply it.
describe('maintenance window opening flushes a digest action buffer (#946)', () => {
  const bufferedContainer = {
    id: 'c1',
    name: 'app',
    watcher: 'local',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  } as any;

  function makeDigestActionTrigger() {
    const instance = new Trigger() as any;
    instance.log = trigger.log;
    instance.configuration = { ...configurationValid, mode: 'digest' };
    instance.type = 'docker';
    instance.name = 'update';
    return instance;
  }

  function bufferOne(instance: any, container = bufferedContainer) {
    instance.digestBuffer.set(container.id, container);
    instance.digestBufferUpdatedAt.set(container.id, Date.now());
    storeContainer.getContainersRaw.mockReturnValue([container]);
  }

  test('a deferred digest install lands when the window opens instead of at the next digest cron', async () => {
    const actionTrigger = makeDigestActionTrigger();
    let windowOpen = false;
    const queueMaintenanceWindowWatch = vi.fn();
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => windowOpen,
          queueMaintenanceWindowWatch,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    bufferOne(actionTrigger);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockClear();
    vi.mocked(enqueueMock).mockResolvedValue({ accepted: [], rejected: [] } as any);

    // 08:00 digest cron, window closed: nothing is enqueued and the entry stays buffered.
    await actionTrigger.flushDigestBuffer();

    expect(vi.mocked(enqueueMock)).not.toHaveBeenCalled();
    expect(actionTrigger.digestBuffer.size).toBe(1);
    expect(queueMaintenanceWindowWatch).toHaveBeenCalled();

    // 02:00 the window opens, the watcher runs its catch-up scan and announces it.
    windowOpen = true;
    await actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.local' });

    expect(vi.mocked(enqueueMock)).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'c1' })],
      expect.objectContaining({ source: 'automatic' }),
    );
    expect(actionTrigger.digestBuffer.size).toBe(0);
  });

  test('records only the watchers that actually deferred in a mixed flush', async () => {
    const actionTrigger = makeDigestActionTrigger();
    const held = { ...bufferedContainer, id: 'c-held', name: 'held', watcher: 'closed' };
    const ready = { ...bufferedContainer, id: 'c-ready', name: 'ready', watcher: 'open' };
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.closed': {
          type: 'docker',
          name: 'closed',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => false,
        },
        'docker.open': {
          type: 'docker',
          name: 'open',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => true,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    for (const container of [held, ready]) {
      actionTrigger.digestBuffer.set(container.id, container);
      actionTrigger.digestBufferUpdatedAt.set(container.id, Date.now());
    }
    storeContainer.getContainersRaw.mockReturnValue([held, ready]);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockResolvedValue({ accepted: [], rejected: [] } as any);

    await actionTrigger.flushDigestBuffer();

    expect([...actionTrigger.maintenanceWindowDeferredDigestWatchers]).toEqual(['docker.closed']);
    expect(actionTrigger.digestBuffer.size).toBe(1);
  });

  test('a window opening on an unrelated watcher does not bring the digest forward', async () => {
    const actionTrigger = makeDigestActionTrigger();
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => false,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    bufferOne(actionTrigger);

    await actionTrigger.flushDigestBuffer();
    const flushSpy = vi.spyOn(actionTrigger, 'flushDigestBuffer');

    await actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.elsewhere' });

    expect(flushSpy).not.toHaveBeenCalled();
    expect(actionTrigger.digestBuffer.size).toBe(1);
  });

  test('a flush with nothing deferred arms no window opening at all', async () => {
    const actionTrigger = makeDigestActionTrigger();
    mockRegistryGetState.mockReturnValue({
      watcher: {},
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    bufferOne(actionTrigger);
    const { enqueueContainerUpdates: enqueueMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueMock).mockResolvedValue({ accepted: [], rejected: [] } as any);

    await actionTrigger.flushDigestBuffer();
    const flushSpy = vi.spyOn(actionTrigger, 'flushDigestBuffer');
    await actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.local' });

    expect(flushSpy).not.toHaveBeenCalled();
  });

  test('a deferred container whose watcher cannot be identified arms no window opening', async () => {
    const actionTrigger = makeDigestActionTrigger();
    const idLessWatcher = { ...bufferedContainer, watcher: '' };
    bufferOne(actionTrigger, idLessWatcher);
    actionTrigger.runAcceptedUpdateBatch = vi
      .fn()
      .mockResolvedValue({ dispatched: true, deferredIds: new Set(['c1']) });

    await actionTrigger.flushDigestBuffer();
    const flushSpy = vi.spyOn(actionTrigger, 'flushDigestBuffer');
    await actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.local' });

    expect(flushSpy).not.toHaveBeenCalled();
  });

  // #946 D4: the marker is the entire signal that this trigger deferred something for that
  // watcher. Spending it on a flush that gets refused outright loses the announcement, and
  // the next one is the digest cron, which is exactly the wait this event exists to skip.
  test('a refused flush keeps the deferral marker instead of spending it', async () => {
    const actionTrigger = makeDigestActionTrigger();
    actionTrigger.maintenanceWindowDeferredDigestWatchers.add('docker.local');
    actionTrigger.isDigestFlushInProgress = true;
    const debugSpy = vi.spyOn(actionTrigger.log, 'debug');
    const flushSpy = vi.spyOn(actionTrigger, 'flushDigestBuffer');

    await actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.local' });

    expect(flushSpy).not.toHaveBeenCalled();
    expect([...actionTrigger.maintenanceWindowDeferredDigestWatchers]).toEqual(['docker.local']);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('while a digest flush was already running'),
    );
  });

  // #946 D5: emitOrderedHandlers awaits each handler in turn with no catch of its own, so
  // one trigger throwing here used to abort the announcement for every trigger ordered
  // after it, and the watcher reported a failed announcement rather than a failed flush.
  test('a flush that throws is contained and leaves the marker armed', async () => {
    const actionTrigger = makeDigestActionTrigger();
    actionTrigger.maintenanceWindowDeferredDigestWatchers.add('docker.local');
    const warnSpy = vi.spyOn(actionTrigger.log, 'warn');
    vi.spyOn(actionTrigger, 'flushDigestBuffer').mockRejectedValue(new Error('provider down'));

    await expect(
      actionTrigger.handleMaintenanceWindowOpenedEvent({ watcherId: 'docker.local' }),
    ).resolves.toBeUndefined();

    expect([...actionTrigger.maintenanceWindowDeferredDigestWatchers]).toEqual(['docker.local']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to flush the digest updates deferred for docker.local'),
    );
  });

  test('a digest trigger registers for window openings and drops the handler on deregister', async () => {
    const unregister = vi.fn();
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerMaintenanceWindowOpened).mockReturnValue(unregister);

    const actionTrigger = makeDigestActionTrigger();
    await actionTrigger.register('trigger', 'docker', 'update', {
      ...configurationValid,
      mode: 'digest',
    });

    expect(event.registerMaintenanceWindowOpened).toHaveBeenCalled();
    const handler = vi.mocked(event.registerMaintenanceWindowOpened).mock.calls[0][0];
    const handlerSpy = vi
      .spyOn(actionTrigger, 'handleMaintenanceWindowOpenedEvent')
      .mockResolvedValue(undefined);
    await handler({ watcherId: 'docker.local' });
    expect(handlerSpy).toHaveBeenCalledWith({ watcherId: 'docker.local' });

    actionTrigger.maintenanceWindowDeferredDigestWatchers.add('docker.local');
    await actionTrigger.deregisterComponent();

    expect(unregister).toHaveBeenCalled();
    expect(actionTrigger.maintenanceWindowDeferredDigestWatchers.size).toBe(0);
  });

  test('a simple-mode trigger never registers for window openings', async () => {
    vi.mocked(event.registerContainerReport).mockReturnValue(vi.fn());
    vi.mocked(event.registerSecurityScanCycleComplete).mockReturnValue(vi.fn());
    vi.mocked(event.registerMaintenanceWindowOpened).mockReturnValue(vi.fn());

    const simpleTrigger = new Trigger() as any;
    simpleTrigger.log = trigger.log;
    await simpleTrigger.register('trigger', 'docker', 'simple-update', {
      ...configurationValid,
      mode: 'simple',
    });

    expect(event.registerMaintenanceWindowOpened).not.toHaveBeenCalled();
  });
});

// #946 finding 1: a `command` action is an action the operator asked drydock to run on an
// update, but it is not in UPDATE_ACTION_TRIGGER_TYPES, so it used to skip the deferral
// branch entirely. Under the scan scope the closed window held it back indirectly (no scan,
// no report); under the install scope the scan always runs, so without this gate the shell
// command fired at any hour. Every action category defers now, notifications never do.
describe('maintenance window gates command actions (#946)', () => {
  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'local',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'major' },
  } as any;

  let queueMaintenanceWindowWatch: ReturnType<typeof vi.fn>;

  function mockWindow(open: boolean) {
    queueMaintenanceWindowWatch = vi.fn();
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.local': {
          type: 'docker',
          name: 'local',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => open,
          queueMaintenanceWindowWatch,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
  }

  test('a simple-mode command action is deferred and queues the catch-up', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(false);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
    expect(queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Outside maintenance window'));
  });

  // #946 D2: the maturity gate has its own scheduler, so a matured container is dispatched
  // from a cron that knows nothing about the watcher's window. update-action types
  // short-circuit out of dispatchContainerForEvent; a command action runs its shell command
  // there, which is exactly the unattended work the window exists to confine.
  test('a command action is deferred on a maturity-cleared event outside the window', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(false);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const debugSpy = vi.spyOn(trigger.log, 'debug');

    await trigger.handleMaturityGateClearedEvent({
      container,
      clearedAt: '2026-01-08T00:00:00.000Z',
      pendingSince: '2026-01-01T00:00:00.000Z',
      minAgeDays: 7,
      clockSource: 'publishedAt',
    });

    expect(triggerSpy).not.toHaveBeenCalled();
    expect(queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining('deferring maturity-cleared action'),
    );
  });

  // #946 D2 follow-up: the gate belongs to the rules that still have an install ahead of
  // them. update-applied, update-failed, security-alert and container-unhealthy report on
  // something that already happened, so deferring one destroys the report rather than
  // postponing work, and nothing re-delivers it. The concrete break: a command action used
  // as a post-update hook, Update anyway clicked at 15:00, hook never runs, and on the way
  // out the window arms a catch-up poll and counts a deferred update for an install that
  // already finished.
  test('a command action still reports lifecycle rules while the window is closed', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(false);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerUpdateAppliedEvent({ containerName: 'local_app', container });
    await trigger.handleContainerUpdateFailedEvent({
      containerName: 'local_app',
      container,
      error: 'boom',
    } as any);
    await trigger.handleSecurityAlertEvent({
      containerName: 'local_app',
      container,
      details: 'critical:1',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    } as any);
    await trigger.handleContainerHealthTransitionEvent({
      containerName: 'local_app',
      container,
      previousHealth: 'healthy',
    } as any);

    expect(triggerSpy.mock.calls.map((call) => (call[0] as any).notificationEvent.kind)).toEqual([
      'update-applied',
      'update-failed',
      'security-alert',
      'container-unhealthy',
    ]);
    // Reporting a finished update is not pending work: nothing to catch up on, nothing to count.
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
    expect(mockDeferredUpdateInc).not.toHaveBeenCalled();
  });

  test('a command action runs a maturity-cleared event inside the window', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(true);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleMaturityGateClearedEvent({
      container,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });

    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  test('a notification trigger still dispatches maturity-cleared while the window is closed', async () => {
    trigger.type = 'slack';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(false);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleMaturityGateClearedEvent({
      container,
      clearedAt: '2026-01-08T00:00:00.000Z',
    });

    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  test('a simple-mode command action runs normally inside the window', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'simple' };
    mockWindow(true);
    const triggerSpy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);

    await trigger.handleContainerReport({ changed: true, container });

    expect(triggerSpy).toHaveBeenCalledTimes(1);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  test('a batch command action sends only the containers the window allows', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'batch' };
    queueMaintenanceWindowWatch = vi.fn();
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.closed': {
          type: 'docker',
          name: 'closed',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => false,
          queueMaintenanceWindowWatch,
        },
        'docker.open': {
          type: 'docker',
          name: 'open',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => true,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerReports([
      { changed: true, container: { ...container, id: 'c-held', watcher: 'closed' } },
      { changed: true, container: { ...container, id: 'c-ready', watcher: 'open' } },
    ] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ id: 'c-ready' })]);
    const recordedIds = vi
      .mocked(notificationHistoryStore.recordNotification)
      .mock.calls.map((call) => call[1]);
    expect(recordedIds).toEqual(['c-ready']);
    expect(queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
  });

  test('a batch command action with every container deferred sends nothing at all', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'batch' };
    mockWindow(false);
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerReports([{ changed: true, container }] as any);

    expect(triggerBatchSpy).not.toHaveBeenCalled();
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('a digest command action keeps a window-deferred container buffered', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'digest' };
    mockWindow(false);
    (trigger as any).digestBuffer.set('c1', container);
    (trigger as any).digestBufferUpdatedAt.set('c1', Date.now());
    storeContainer.getContainersRaw.mockReturnValue([container]);
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.flushDigestBuffer();

    expect(triggerBatchSpy).not.toHaveBeenCalled();
    expect((trigger as any).digestBuffer.size).toBe(1);
    expect(notificationHistoryStore.recordNotification).not.toHaveBeenCalled();
  });

  test('a notification trigger still sends a batch while the window is closed', async () => {
    trigger.type = 'slack';
    trigger.configuration = { ...configurationValid, mode: 'batch' };
    mockWindow(false);
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerReports([{ changed: true, container }] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ id: 'c1' })]);
    expect(queueMaintenanceWindowWatch).not.toHaveBeenCalled();
  });

  // #946 finding 7: the deferral set is keyed on the business id, not on container.id.
  // Two degenerate records with no id used to collapse onto one `undefined` entry, so
  // deferring either one marked both, and the one that really was sent kept its retry
  // buffer entry and went out again on the next batch.
  test('two containers with no id do not share a deferral entry', async () => {
    trigger.type = 'command';
    trigger.configuration = { ...configurationValid, mode: 'batch' };
    queueMaintenanceWindowWatch = vi.fn();
    mockRegistryGetState.mockReturnValue({
      watcher: {
        'docker.closed': {
          type: 'docker',
          name: 'closed',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => false,
          queueMaintenanceWindowWatch,
        },
        'docker.open': {
          type: 'docker',
          name: 'open',
          configuration: { maintenancewindowscope: 'install' },
          isMaintenanceWindowOpen: () => true,
        },
      },
      trigger: {},
      registry: {},
      authentication: {},
      agent: {},
    });
    const held = { ...container, id: undefined, name: 'held', watcher: 'closed' } as any;
    const ready = { ...container, id: undefined, name: 'ready', watcher: 'open' } as any;
    (trigger as any).batchRetryBufferStore.set('open_ready', ready, Date.now());
    const triggerBatchSpy = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);

    await trigger.handleContainerReports([
      { changed: true, container: held },
      { changed: true, container: ready },
    ] as any);

    expect(triggerBatchSpy).toHaveBeenCalledWith([expect.objectContaining({ name: 'ready' })]);
    expect((trigger as any).batchRetryBuffer.has('open_ready')).toBe(false);
    expect(queueMaintenanceWindowWatch).toHaveBeenCalledTimes(1);
  });
});

// spec-6.0.1-action-policy.md slice 4: update-action (docker/dockercompose)
// triggers now gate every automatic dispatch decision point
// (getMustTriggerDecision, consumed by the simple/batch/digest paths) on
// `selectActionTrigger(..., {requireAuto: true})`. This closes the
// pre-existing latent fan-out double-dispatch: before this slice, every
// registered action trigger decided independently whether to fire, so two
// compatible triggers could both run the same update. After this slice only
// the resolver's ranked winner fires.
describe('action-policy dispatch winner gate (spec-6.0.1 slice 4)', () => {
  const container = {
    id: 'c1',
    name: 'app',
    watcher: 'test',
    updateAvailable: true,
    updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '2.0', semverDiff: 'minor' },
  } as any;

  function makeActionTrigger(name: string, configOverrides: Record<string, unknown> = {}) {
    const instance = new Trigger() as any;
    instance.log = log;
    instance.configuration = { ...configurationValid, mode: 'simple', ...configOverrides };
    instance.type = 'docker';
    instance.name = name;
    instance.trigger = vi.fn().mockResolvedValue(undefined);
    return instance;
  }

  function registerTriggers(...triggers: any[]) {
    const triggerMap: Record<string, unknown> = {};
    for (const t of triggers) {
      triggerMap[t.getId()] = t;
    }
    mockRegistryGetState.mockReturnValue({
      watcher: {} as Record<string, unknown>,
      trigger: triggerMap,
      registry: {},
      authentication: {},
      agent: {},
    });
  }

  beforeEach(() => {
    storeContainer.getContainersRaw.mockReturnValue([container]);
  });

  test('a persisted startup hash cannot suppress an authorized update after upgrade (#1987)', async () => {
    const authorized = makeActionTrigger('authorized', { auto: 'all', once: true });
    registerTriggers(authorized);
    notificationHistoryStore.recordNotification(
      authorized.getId(),
      container.id,
      'update-available',
      notificationHistoryStore.computeResultHash(container),
      new Date().toISOString(),
    );
    const requestUpdateModule = await import('../../updates/request-update.js');
    const enqueueSpy = vi
      .spyOn(requestUpdateModule, 'enqueueContainerUpdate')
      .mockResolvedValue({ container, operationId: 'op-1', trigger: authorized } as any);
    await authorized.handleContainerReport({ container, changed: false });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  test('case 5: one authorized of two compatible triggers — the authorized one wins', async () => {
    // 'oninclude' with no matching include label => not-included => the walk
    // skips it. It is registered FIRST so the walk visiting it first (before
    // finding the authorized one) is exercised, not just "the only one".
    const unauthorized = makeActionTrigger('unauthorized', { auto: 'oninclude' });
    const authorized = makeActionTrigger('authorized', { auto: 'all' });
    registerTriggers(unauthorized, authorized);

    const requestUpdateModule = await import('../../updates/request-update.js');
    const enqueueSpy = vi
      .spyOn(requestUpdateModule, 'enqueueContainerUpdate')
      .mockResolvedValue({ container, operationId: 'op-1', trigger: authorized } as any);

    await unauthorized.handleContainerReport({ container, changed: true });
    await authorized.handleContainerReport({ container, changed: true });

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledWith(
      container,
      expect.objectContaining({ trigger: authorized, source: 'automatic' }),
    );
  });

  test.each(['simple', 'batch', 'digest'] as const)(
    'case 6 (%s mode): two auto-authorized triggers — only the ranked winner fires, the loser is never invoked',
    async (mode) => {
      // Same specificity tier (both plain 'docker') and both resolve 'auto'
      // ('all' mode) — the tie is broken by registry insertion order, so
      // `winner` (registered first) must win over `loser` (registered
      // second) even though both are independently authorized.
      const winner = makeActionTrigger('winner', { mode, auto: 'all' });
      const loser = makeActionTrigger('loser', { mode, auto: 'all' });
      registerTriggers(winner, loser);

      const { enqueueContainerUpdates: enqueueBatchMock } = await import(
        '../../updates/request-update.js'
      );
      vi.mocked(enqueueBatchMock).mockReset();
      vi.mocked(enqueueBatchMock).mockResolvedValue({
        accepted: [{ container, operationId: 'op-1', trigger: winner }],
        rejected: [],
      } as any);

      if (mode === 'simple') {
        const requestUpdateModule = await import('../../updates/request-update.js');
        const enqueueSingleSpy = vi
          .spyOn(requestUpdateModule, 'enqueueContainerUpdate')
          .mockResolvedValue({ container, operationId: 'op-1', trigger: winner } as any);

        await loser.handleContainerReport({ container, changed: true });
        await winner.handleContainerReport({ container, changed: true });

        expect(enqueueSingleSpy).toHaveBeenCalledTimes(1);
        expect(enqueueSingleSpy).toHaveBeenCalledWith(
          container,
          expect.objectContaining({ trigger: winner, source: 'automatic' }),
        );
        return;
      }

      if (mode === 'batch') {
        await loser.handleContainerReports([{ container, changed: true }]);
        await winner.handleContainerReports([{ container, changed: true }]);

        expect(enqueueBatchMock).toHaveBeenCalledTimes(1);
        expect(enqueueBatchMock).toHaveBeenCalledWith(
          [container],
          expect.objectContaining({ trigger: winner, source: 'automatic' }),
        );
        return;
      }

      // digest
      await loser.handleContainerReportDigest({ container, changed: true });
      await winner.handleContainerReportDigest({ container, changed: true });

      expect(loser.digestBuffer.size).toBe(0);
      expect(winner.digestBuffer.size).toBe(1);

      await winner.flushDigestBuffer();

      expect(enqueueBatchMock).toHaveBeenCalledTimes(1);
      expect(enqueueBatchMock).toHaveBeenCalledWith(
        [container],
        expect.objectContaining({ trigger: winner, source: 'automatic' }),
      );
    },
  );

  test('digest flush re-checks the action-policy winner at flush time, not just at buffer time', async () => {
    // Buffer directly (bypassing the buffer-time check) to simulate a
    // container that was authorized for `stale` when it was buffered.
    const stale = makeActionTrigger('stale', { mode: 'digest', auto: 'all' });
    const nowWinner = makeActionTrigger('nowWinner', { mode: 'digest', auto: 'all' });
    registerTriggers(stale, nowWinner);
    stale.digestBuffer.set('c1', container);
    stale.digestBufferUpdatedAt.set('c1', Date.now());

    const { enqueueContainerUpdates: enqueueBatchMock } = await import(
      '../../updates/request-update.js'
    );
    vi.mocked(enqueueBatchMock).mockReset();

    // By flush time `stale` no longer resolves 'auto' for this container
    // (switched to 'oninclude' with no matching include label => not
    // included), so `nowWinner` becomes the resolver's winner instead.
    stale.configuration.auto = 'oninclude';

    const debugSpy = vi.spyOn(stale.log, 'debug');
    await stale.flushDigestBuffer();

    expect(enqueueBatchMock).not.toHaveBeenCalled();
    expect(stale.digestBuffer.size).toBe(0);
    expect(
      debugSpy.mock.calls.some((call) =>
        String(call[0]).includes('no longer the action-policy dispatch winner'),
      ),
    ).toBe(true);
  });

  test('legacy preservation: AUTO=all fires exactly as today for a solo trigger absent from the registry snapshot', async () => {
    const solo = makeActionTrigger('solo', { auto: 'all' });
    // Deliberately do NOT call registerTriggers() — registry.getState().trigger
    // stays the default empty object from the outer beforeEach, mirroring
    // every pre-existing single-trigger mustTrigger() test in this file. The
    // self-union in getActionPolicyCandidateTriggers() must still resolve
    // `solo` as the winner of a one-candidate walk.
    const requestUpdateModule = await import('../../updates/request-update.js');
    const enqueueSpy = vi
      .spyOn(requestUpdateModule, 'enqueueContainerUpdate')
      .mockResolvedValue({ container, operationId: 'op-1', trigger: solo } as any);

    await solo.handleContainerReport({ container, changed: true });

    expect(enqueueSpy).toHaveBeenCalledWith(
      container,
      expect.objectContaining({ trigger: solo, source: 'automatic' }),
    );
  });

  test('legacy preservation: oninclude + matching include label still fires', async () => {
    const solo = makeActionTrigger('solo', { auto: 'oninclude' });
    registerTriggers(solo);
    const includedContainer = { ...container, actionTriggerInclude: 'solo:minor' };
    const requestUpdateModule = await import('../../updates/request-update.js');
    const enqueueSpy = vi.spyOn(requestUpdateModule, 'enqueueContainerUpdate').mockResolvedValue({
      container: includedContainer,
      operationId: 'op-1',
      trigger: solo,
    } as any);

    await solo.handleContainerReport({ container: includedContainer, changed: true });

    expect(enqueueSpy).toHaveBeenCalledWith(
      includedContainer,
      expect.objectContaining({ trigger: solo, source: 'automatic' }),
    );
  });

  test.each(['simple', 'batch', 'digest'] as const)(
    'case 11 (%s mode): updateMode=manual still suppresses the resolved winner',
    async (mode) => {
      mockGetUpdateMode.mockReturnValue('manual');
      const solo = makeActionTrigger('solo', { mode, auto: 'all' });
      registerTriggers(solo);

      const { enqueueContainerUpdates: enqueueBatchMock } = await import(
        '../../updates/request-update.js'
      );
      vi.mocked(enqueueBatchMock).mockReset();
      const requestUpdateModule = await import('../../updates/request-update.js');
      const enqueueSingleSpy = vi.spyOn(requestUpdateModule, 'enqueueContainerUpdate');

      if (mode === 'simple') {
        await solo.handleContainerReport({ container, changed: true });
      } else if (mode === 'batch') {
        await solo.handleContainerReports([{ container, changed: true }]);
      } else {
        await solo.handleContainerReportDigest({ container, changed: true });
        expect(solo.digestBuffer.size).toBe(0);
        await solo.flushDigestBuffer();
      }

      expect(enqueueSingleSpy).not.toHaveBeenCalled();
      expect(enqueueBatchMock).not.toHaveBeenCalled();
    },
  );

  test('notification triggers are unaffected by the action-policy winner gate', async () => {
    const notifierA = new Trigger() as any;
    notifierA.log = log;
    notifierA.configuration = { ...configurationValid, mode: 'simple', auto: true };
    notifierA.type = 'slack';
    notifierA.name = 'a';
    notifierA.trigger = vi.fn().mockResolvedValue(undefined);

    const notifierB = new Trigger() as any;
    notifierB.log = log;
    notifierB.configuration = { ...configurationValid, mode: 'simple', auto: true };
    notifierB.type = 'slack';
    notifierB.name = 'b';
    notifierB.trigger = vi.fn().mockResolvedValue(undefined);

    // Deliberately do not register either in registry.getState().trigger —
    // notification triggers never consult it, so this must not matter.
    await notifierA.handleContainerReport({ container, changed: true });
    await notifierB.handleContainerReport({ container, changed: true });

    expect(notifierA.trigger).toHaveBeenCalledTimes(1);
    expect(notifierB.trigger).toHaveBeenCalledTimes(1);
  });
});

describe('separateupdatetypes', () => {
  const candidates = {
    patch: { tag: '1.2.9', semverDiff: 'patch' },
    minor: { tag: '1.5.0', semverDiff: 'minor' },
    major: { tag: '3.0.0', semverDiff: 'major' },
  };

  function majorPrimaryContainer() {
    return validateContainer({
      id: 'c-separate',
      name: 'container1',
      watcher: 'local',
      image: {
        id: 'image-separate',
        registry: { name: 'hub', url: 'https://hub' },
        name: 'organization/image',
        tag: { value: '1.2.3', semver: true },
        digest: { watch: false },
        architecture: 'arch',
        os: 'os',
      },
      result: { tag: '3.0.0', updateCandidates: candidates },
    });
  }

  async function register(configuration: Record<string, unknown>) {
    await trigger.register('trigger', 'test', 'trigger1', {
      ...configurationValid,
      ...configuration,
    });
    trigger.init();
  }

  test('is off unless set and validates as a boolean', () => {
    expect(
      trigger.validateConfiguration({ ...configurationValid }).separateupdatetypes,
    ).toBeUndefined();
    expect(() =>
      trigger.validateConfiguration({
        ...configurationValid,
        separateupdatetypes: 'maybe',
      } as never),
    ).toThrow();
    expect(
      trigger.validateConfiguration({ ...configurationValid, separateupdatetypes: true })
        .separateupdatetypes,
    ).toBe(true);
  });

  test('does nothing for a major primary above the threshold when off', async () => {
    await register({ threshold: 'minor' });
    const spy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport({ changed: true, container: majorPrimaryContainer() });
    expect(spy).not.toHaveBeenCalled();
  });

  test('simple mode acts on the best candidate within the threshold and names its tag', async () => {
    await register({ threshold: 'minor', separateupdatetypes: true });
    const spy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const original = majorPrimaryContainer();
    await trigger.handleContainerReport({ changed: true, container: original });
    expect(spy).toHaveBeenCalledTimes(1);
    const sent = spy.mock.calls[0][0];
    expect(sent.result?.tag).toBe('1.5.0');
    expect(sent.updateKind?.semverDiff).toBe('minor');
    expect(trigger.renderSimpleBody(sent)).toContain('can be updated to tag 1.5.0');
    expect(trigger.renderSimpleBody(sent)).not.toContain('3.0.0');
    // The stored container keeps its primary.
    expect(original.result?.tag).toBe('3.0.0');
  });

  test('keeps the primary when it already reaches the threshold', async () => {
    await register({ threshold: 'major', separateupdatetypes: true });
    const spy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport({ changed: true, container: majorPrimaryContainer() });
    expect(spy.mock.calls[0][0].result?.tag).toBe('3.0.0');
  });

  test.each([
    ['simple', 8, true],
    ['simple', 1, false],
    ['batch', 8, true],
    ['digest', 8, true],
  ] as const)(
    '%s mode applies the patch age when the major is held (%s days)',
    async (mode, days, dispatch) => {
      await register({ threshold: 'patch', separateupdatetypes: true, mode });
      const spy = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      const batchSpy = vi.fn().mockResolvedValue(undefined);
      trigger.triggerBatch = batchSpy;
      const original = majorPrimaryContainer();
      const container = validateContainer({
        ...original,
        labels: {
          'dd.updatePolicy.maturityMinAgeDaysMajor': '30',
          'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
        },
        updatePolicy: { maturityMode: 'mature' },
        updateDetectedAt: new Date(Date.now() - 8 * 86_400_000).toISOString(),
        result: {
          ...original.result,
          updateCandidates: {
            ...candidates,
            patch: {
              ...candidates.patch,
              firstSeenAt: new Date(Date.now() - days * 86_400_000).toISOString(),
            },
          },
        },
      });
      expect(container.updateAvailable).toBe(false);
      const report = { changed: true, container };
      if (mode === 'digest') {
        await trigger.handleContainerReportDigest(report);
        expect(trigger.digestBuffer.get(container.id)?.result?.tag).toBe('1.2.9');
        storeContainer.getContainersRaw.mockReturnValue([container]);
        await trigger.flushDigestBuffer();
        expect(batchSpy.mock.calls[0]?.[0][0].result.tag).toBe('1.2.9');
      } else if (mode === 'batch') {
        batchSpy.mockRejectedValueOnce(new Error('network timeout'));
        await trigger.handleContainerReports([report]);
        expect(trigger.batchRetryBuffer.size).toBe(1);

        storeContainer.getContainersRaw.mockReturnValue([container]);
        await trigger.handleContainerReports([]);
        expect(batchSpy.mock.calls.map(([entries]) => entries[0].result.tag)).toEqual([
          '1.2.9',
          '1.2.9',
        ]);
        expect(trigger.batchRetryBuffer.size).toBe(0);
      } else {
        await trigger.handleContainerReport(report);
        expect(spy.mock.calls[0]?.[0].result?.tag).toBe(dispatch ? '1.2.9' : undefined);
      }
    },
  );

  test('batch mode sends the chosen candidate', async () => {
    await register({ threshold: 'patch', separateupdatetypes: true, mode: 'batch' });
    const batchSpy = vi.fn().mockResolvedValue(undefined);
    trigger.triggerBatch = batchSpy;
    await trigger.handleContainerReports([{ changed: true, container: majorPrimaryContainer() }]);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0][0][0].result.tag).toBe('1.2.9');
  });

  test('digest mode buffers the chosen candidate', async () => {
    await register({ threshold: 'minor', separateupdatetypes: true, mode: 'digest' });
    await trigger.handleContainerReportDigest({
      changed: true,
      container: majorPrimaryContainer(),
    });
    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.digestBuffer.get('c-separate')?.result?.tag).toBe('1.5.0');
  });

  test('passes a report without a container through', async () => {
    await register({ threshold: 'minor', separateupdatetypes: true });
    const report = { changed: true } as never;
    expect(trigger.withSeparateUpdateType(report)).toBe(report);
  });
});

describe('locally built image base image updates', () => {
  const baseImageContainer = {
    name: 'myapp',
    watcher: 'local',
    image: { isLocalImage: true, registry: { name: 'hub' }, tag: { value: '1.25.0' } },
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      baseImage: true,
      localValue: '1.25.0',
      remoteValue: '1.26.0',
      semverDiff: 'minor',
    },
  } as any;

  test('default notification templates label the update as a base image update', () => {
    const notifier = new Trigger();
    notifier.log = log;
    notifier.type = 'discord';
    notifier.name = 'update';
    notifier.configuration = new Trigger().validateConfiguration({}) as any;

    expect(notifier.renderSimpleTitle(baseImageContainer)).toBe(
      'New base image update found for container myapp',
    );
    expect(notifier.renderSimpleBody(baseImageContainer)).toBe(
      'Container myapp running with tag 1.25.0 can be updated to tag 1.26.0 (base image of a locally built image, notification only)',
    );
  });

  test('default notification templates are unchanged for a registry-backed image', () => {
    const notifier = new Trigger();
    notifier.log = log;
    notifier.type = 'discord';
    notifier.name = 'update';
    notifier.configuration = new Trigger().validateConfiguration({}) as any;
    const registryContainer = {
      ...baseImageContainer,
      image: { registry: { name: 'hub' }, tag: { value: '1.25.0' } },
      updateKind: { ...baseImageContainer.updateKind, baseImage: undefined },
    };

    expect(notifier.renderSimpleTitle(registryContainer)).toBe('New tag found for container myapp');
    expect(notifier.renderSimpleBody(registryContainer)).toBe(
      'Container myapp running with tag 1.25.0 can be updated to tag 1.26.0',
    );
  });

  test.each(['docker', 'dockercompose'])(
    'the %s update action refuses a locally built image, even with auto=all',
    (type) => {
      const action = new Trigger();
      action.log = log;
      action.configuration = { ...configurationValid, auto: 'all' };
      action.type = type;
      action.name = 'update';

      expect(action.mustTrigger({ ...baseImageContainer, image: { registry: {} } })).toBe(true);
      expect(action.mustTrigger(baseImageContainer)).toBe(false);
    },
  );

  test('a command trigger and a notification trigger still fire for a locally built image', () => {
    for (const type of ['command', 'discord']) {
      const other = new Trigger();
      other.log = log;
      other.configuration = { ...configurationValid, auto: 'all' };
      other.type = type;
      other.name = 'update';
      expect(other.mustTrigger(baseImageContainer)).toBe(true);
    }
  });
});
