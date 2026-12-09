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

describe('buffer eviction is logged through the trigger logger', () => {
  test.each([
    ['digestBufferStore', 'digest buffer', 'digestBufferMaxEntries'],
    ['batchRetryBufferStore', 'batch retry buffer', 'batchRetryBufferMaxEntries'],
    ['securityDigestBufferStore', 'security digest cycle buffer', 'securityDigestBufferMaxCycles'],
  ])('%s names itself and logs stale and overflow evictions', (store, name, maxField) => {
    const trigger = createTrigger('slack');
    trigger.bufferEntryRetentionMs = 1000;
    trigger[store].set('old', {} as any, 0);
    trigger[store].set('fresh', {} as any, 5000);
    expect(trigger.log.debug).toHaveBeenCalledWith(`Evicted stale ${name} entry old`);

    trigger[maxField] = 1;
    trigger[store].set('newest', {} as any, 5001);
    expect(trigger.log.warn).toHaveBeenCalledWith(
      `Evicted oldest ${name} entry fresh after reaching the 1-entry limit`,
    );
  });

  test('the security buffer is pruned before a cycle is flushed', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleSecurityAlertEvent({
      containerName: 'n1',
      cycleId: 'cycle-1',
      summary: { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 },
    });
    trigger.securityDigestBufferUpdatedAt.set('cycle-1', 0);
    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Security digest cycle-complete for cycle-1 — no buffered entries, suppressing notification',
    );
  });
});

describe('skip bookkeeping helpers', () => {
  test('recordSkip ignores a missing container, an empty id and action triggers', () => {
    const slack = createTrigger('slack');
    slack.recordSkip(undefined, 'rule-disabled');
    slack.recordSkip({ id: '' }, 'rule-disabled');
    slack.recordSkip({ id: 5 }, 'rule-disabled');
    createTrigger('command').recordSkip({ id: 'c1' }, 'rule-disabled');
    expect(getNotificationSkipsSnapshot()).toEqual([]);
    slack.recordSkip({ id: 'c1' }, 'rule-disabled', 'why');
    expect(getNotificationSkipsSnapshot()).toMatchObject([{ containerId: 'c1', detail: 'why' }]);
  });

  test('clearSkip tolerates a missing container and only clears a real id', () => {
    const slack = createTrigger('slack');
    slack.recordSkip({ id: 'c1' }, 'rule-disabled');
    expect(() => slack.clearSkip(undefined)).not.toThrow();
    slack.clearSkip({ id: '' });
    slack.clearSkip({ id: 'other' });
    expect(getNotificationSkipsSnapshot()).toHaveLength(1);
    slack.clearSkip({ id: 'c1' });
    expect(getNotificationSkipsSnapshot()).toHaveLength(0);
  });

  test('the group-policy hold log copes with a container that has no group policy', () => {
    const trigger = createTrigger('command');
    expect(() => trigger.logGroupPolicyBatchHold(createContainer('c1'))).not.toThrow();
  });

  test('getErrorMessage handles errors, symbols and plain values', () => {
    expect((Trigger as any).getErrorMessage(new Error('boom'))).toBe('boom');
    expect((Trigger as any).getErrorMessage(Symbol('sym'))).toBe('Symbol(sym)');
    expect((Trigger as any).getErrorMessage(42)).toBe('42');
  });
});

describe('update-available dispatch decision', () => {
  test('action triggers are exempt and notification triggers ask the rule store', () => {
    const command = createTrigger('command');
    expect(command.getUpdateAvailableAutoTriggerDispatchDecision()).toEqual({
      enabled: true,
      reason: 'action-trigger-exempt-from-notification-rule',
    });
    expect(notificationStore.getTriggerDispatchDecisionForRule).not.toHaveBeenCalled();

    const slack = createTrigger('slack');
    slack.getUpdateAvailableAutoTriggerDispatchDecision();
    expect(notificationStore.getTriggerDispatchDecisionForRule).toHaveBeenCalledWith(
      'update-available',
      slack.getId(),
      {
        allowAllWhenNoTriggers: true,
        defaultWhenRuleMissing: true,
        applyQuietHours: true,
        countSuppression: true,
      },
    );
  });

  test.each([
    ['rule-disabled', 'update-available notification rule is disabled'],
    ['excluded-from-allow-list', 'update-available notification rule excludes this trigger'],
  ])('a digest trigger warns once when the rule says %s', (reason, text) => {
    const trigger = createTrigger('slack', 'digest');
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason,
    } as any);
    trigger.getUpdateAvailableAutoTriggerDispatchDecision();
    trigger.getUpdateAvailableAutoTriggerDispatchDecision();
    expect(trigger.log.warn).toHaveBeenCalledTimes(1);
    expect(trigger.log.warn).toHaveBeenCalledWith(expect.stringContaining(text));
  });

  test('a non-digest trigger, an enabled rule or another reason never warns', () => {
    const simple = createTrigger('slack', 'simple');
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    } as any);
    simple.getUpdateAvailableAutoTriggerDispatchDecision();

    const digest = createTrigger('slack', 'digest');
    digest.getUpdateAvailableAutoTriggerDispatchDecision();
    digest.log.warn.mockClear();
    const other = createTrigger('slack', 'digest');
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'quiet-hours',
    } as any);
    other.getUpdateAvailableAutoTriggerDispatchDecision();
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: true,
      reason: 'rule-disabled',
    } as any);
    const enabled = createTrigger('slack', 'digest');
    enabled.getUpdateAvailableAutoTriggerDispatchDecision();

    expect(simple.log.warn).not.toHaveBeenCalled();
    expect(other.log.warn).not.toHaveBeenCalled();
    expect(enabled.log.warn).not.toHaveBeenCalled();
  });
});

describe('findContainerByBusinessId', () => {
  test('matches on the notification key or on the full name, and clones the match', () => {
    const trigger = createTrigger('slack');
    const byId = createContainer('c1');
    const second = createContainer('c2', { name: 'other', watcher: 'w2' });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([byId, second]);
    expect(trigger.findContainerByBusinessId('c1')).toEqual(byId);
    expect(trigger.findContainerByBusinessId('c1')).not.toBe(byId);
    expect(trigger.findContainerByBusinessId('w2_other')).toEqual(second);
    expect(trigger.findContainerByBusinessId('nope')).toBeUndefined();
  });
});

describe('include and exclude evaluation', () => {
  test.each([
    ['all', true],
    ['none', true],
    ['oninclude', false],
    ['onauto', false],
  ])('with no include label and auto=%s the trigger is included=%s', (auto, expected) => {
    const trigger = createTrigger('slack', 'simple', { auto });
    expect(trigger.isTriggerIncluded(createContainer('c1'), undefined)).toBe(expected);
  });

  test('an explicit include list is matched against the trigger id', () => {
    const trigger = createTrigger('slack', 'simple', { auto: 'oninclude' });
    expect(trigger.isTriggerIncluded(createContainer('c1'), trigger.getId())).toBe(true);
    expect(trigger.isTriggerIncluded(createContainer('c1'), 'other.trigger')).toBe(false);
  });

  test('an empty or missing exclude list excludes nothing', () => {
    const trigger = createTrigger('slack');
    expect(trigger.isTriggerExcluded(createContainer('c1'), undefined)).toBe(false);
    expect(trigger.isTriggerExcluded(createContainer('c1'), '')).toBe(false);
    expect(trigger.isTriggerExcluded(createContainer('c1'), trigger.getId())).toBe(true);
  });

  test('the not-allowed reason names the category and the lists', () => {
    const trigger = createTrigger('slack');
    const excluded = createContainer('c1', { notificationTriggerExclude: trigger.getId() });
    expect(trigger.getMustTriggerDecision(excluded)).toEqual({
      allowed: false,
      reason: `category=notification, triggerInclude=<none>, triggerExclude=${trigger.getId()}, included=true, excluded=true`,
    });
  });

  test('each fixed rejection reason is reported verbatim', () => {
    const slack = createTrigger('slack');
    expect(
      slack.getMustTriggerDecision(createContainer('c1', { name: 'app-old-1700000000000' })),
    ).toEqual({ allowed: false, reason: 'rollback-container' });

    const grouped = createTrigger('slack', 'simple', { group: 'payments' });
    expect(grouped.getMustTriggerDecision(createContainer('c1'))).toEqual({
      allowed: false,
      reason: 'notification group mismatch',
    });

    expect(createTrigger('command').getMustTriggerDecision(createContainer('file-abc'))).toEqual({
      allowed: false,
      reason: 'file-sourced container is notification-only',
    });

    const docker = createTrigger('docker');
    expect(
      docker.getMustTriggerDecision(
        createContainer('c1', { image: { name: 'x', isLocalImage: true } }),
      ),
    ).toEqual({
      allowed: false,
      reason: 'locally built image: base image updates are notification-only',
    });
    docker.isActionPolicyDispatchWinner = () => false;
    expect(docker.getMustTriggerDecision(createContainer('c1'))).toEqual({
      allowed: false,
      reason: 'action policy resolver did not select this trigger for automatic dispatch',
    });
  });
});

describe('report helpers', () => {
  test('withCurrentGroupPolicy and withSeparateUpdateType hand back the same report when nothing changes', () => {
    const trigger = createTrigger('slack');
    const r = report(createContainer('c1'));
    expect(Trigger.withCurrentGroupPolicy(r)).toBe(r);
    expect(trigger.withSeparateUpdateType(r)).toBe(r);
    const empty = { changed: true } as any;
    expect(Trigger.withCurrentGroupPolicy(empty)).toBe(empty);
    expect(trigger.withSeparateUpdateType(empty)).toBe(empty);
  });

  test('canonicalizeReportName tolerates a report with no container', () => {
    expect(() => Trigger.canonicalizeReportName({ changed: false } as any)).not.toThrow();
  });

  test('batch reports are canonicalized before they are sent', async () => {
    const trigger = createTrigger('slack', 'batch');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReports([
      report(createContainer('c1', { name: '0123456789ab_nginx' })),
    ]);
    expect(send.mock.calls[0][0][0].name).toBe('nginx');
  });
});

describe('security digest', () => {
  const alert = (trigger: any, name: string, summary: Record<string, number>) =>
    trigger.handleSecurityAlertEvent({
      containerName: name,
      cycleId: 'cycle-1',
      summary: { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, ...summary },
    });

  const buildDigest = async (configuration: Record<string, unknown>) => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest', ...configuration });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await alert(trigger, 'A', { critical: 2, high: 1, medium: 2, low: 1, unknown: 1 });
    await alert(trigger, 'B', { high: 3, low: 1, unknown: 1 });
    await alert(trigger, 'C', { medium: 4, low: 1, unknown: 1 });
    await alert(trigger, 'D', { low: 5, unknown: 1 });
    await alert(trigger, 'E', { unknown: 6 });
    await alert(trigger, 'F', { medium: 1, low: 1 });
    await alert(trigger, 'G', { high: 1, medium: 1, low: 1 });
    await alert(trigger, 'H', { low: 1, unknown: 1 });
    await alert(trigger, 'I', { unknown: 9 });
    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-1',
      scannedCount: 20,
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:05:00.000Z',
    });
    return { trigger, send };
  };

  test('counts every container in exactly one severity bucket', async () => {
    const { send } = await buildDigest({
      securitydigesttitle:
        '${scan.criticalCount}/${scan.highCount}/${scan.mediumCount}/${scan.lowCount}/${scan.unknownCount}/${scan.alertCount}',
      securitydigestbody: 'x',
    });
    expect(send.mock.calls[0][1].title).toBe('1/2/2/2/2/9');
  });

  test('lists critical and high containers in severity order and sorts rows by every severity', async () => {
    const { send } = await buildDigest({
      securitydigesttitle: 'title',
      securitydigestbody: '${scan.criticalList}#${scan.highList}#${scan.containers}',
    });
    const [criticalList, highList, rows] = send.mock.calls[0][1].body.split('#');
    expect(criticalList).toBe('- A: critical=2, high=1');
    expect(highList).toBe('- B: high=3, medium=0\n- G: high=1, medium=1');
    expect(JSON.parse(rows).map((row: any) => row.name)).toEqual([
      'A',
      'B',
      'G',
      'C',
      'F',
      'D',
      'H',
      'I',
      'E',
    ]);
  });

  test('joins multiple critical entries on new lines', async () => {
    const trigger = createTrigger('slack', 'simple', {
      securitymode: 'digest',
      securitydigestbody: '${scan.criticalList}',
    });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await alert(trigger, 'A', { critical: 2 });
    await alert(trigger, 'B', { critical: 1 });
    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 2 });
    expect(send.mock.calls[0][1].body).toBe('- A: critical=2, high=0\n- B: critical=1, high=0');
  });

  test('the default templates read naturally and pluralise the noun', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await alert(trigger, 'A', { critical: 1 });
    await trigger.handleSecurityScanCycleCompleteEvent({
      cycleId: 'cycle-1',
      scannedCount: 4,
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:05:00.000Z',
    });
    expect(send.mock.calls[0][1]).toEqual({
      eventKind: 'security-alert-digest',
      title: 'Security scan complete: 1 container with findings',
      body: [
        'Security scan complete: 1 of 4 containers have findings.',
        '',
        'CRITICAL (1):',
        '- A: critical=1, high=0',
        '',
        'HIGH (0):',
        '',
        '',
        'Scan ran from 2026-01-01T00:00:00.000Z to 2026-01-01T00:05:00.000Z.',
      ].join('\n'),
    });
  });

  test('uses the configured title and body templates, and falls back to now for missing times', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-03T03:03:03.000Z'));
    try {
      const trigger = createTrigger('slack', 'simple', {
        securitymode: 'batch+digest',
        securitydigesttitle: 'T ${scan.cycleId} ${scan.containerNoun}',
        securitydigestbody: 'B ${scan.startedAt} ${scan.completedAt}',
      });
      const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
      await alert(trigger, 'A', { critical: 1 });
      await alert(trigger, 'B', { critical: 1 });
      await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 2 });
      expect(send.mock.calls[0][1]).toMatchObject({
        title: 'T cycle-1 containers',
        body: 'B 2026-03-03T03:03:03.000Z 2026-03-03T03:03:03.000Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('the cycle-complete event does nothing unless the trigger is security-digest capable', async () => {
    for (const securitymode of ['simple', 'batch', undefined]) {
      const trigger = createTrigger('slack', 'simple', { securitymode });
      const flushSpy = vi.spyOn(trigger, 'flushDigestBuffer');
      await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'c', scannedCount: 1 });
      expect(flushSpy).not.toHaveBeenCalled();
    }
    for (const securitymode of ['digest', 'batch+digest', 'DIGEST']) {
      const trigger = createTrigger('slack', 'simple', { securitymode });
      const flushSpy = vi.spyOn(trigger, 'flushDigestBuffer').mockResolvedValue(undefined);
      await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'c', scannedCount: 1 });
      expect(flushSpy).toHaveBeenCalledWith({
        eventKind: 'security-alert-digest',
        cycleId: 'c',
        cyclePayload: { cycleId: 'c', scannedCount: 1 },
      });
    }
  });

  test('a non-group trigger buffers rows without a container clone', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    await trigger.handleSecurityAlertEvent({ containerName: 'c1', cycleId: 'cycle-1' });
    const entry = [...trigger.securityDigestBuffer.get('cycle-1').values()][0];
    expect(entry).not.toHaveProperty('container');
    expect(entry.summary).toEqual({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 });
  });

  test('flush counts success and failure, and keeps the entries after a failed send', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest' });
    const send = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(undefined);
    await alert(trigger, 'A', { critical: 1 });
    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 1 });
    expect(mockTriggerInc).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    expect(trigger.log.warn).toHaveBeenCalledWith(
      'Security digest flush failed for cycle cycle-1 (down)',
    );
    expect(trigger.securityDigestBuffer.has('cycle-1')).toBe(true);

    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 1 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(mockTriggerInc).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success' }));
    expect(trigger.securityDigestBuffer.has('cycle-1')).toBe(false);
  });

  test('a security flush without a cycle id or payload is refused', async () => {
    const trigger = createTrigger('slack');
    await trigger.flushDigestBuffer({ eventKind: 'security-alert-digest' });
    await trigger.flushDigestBuffer({ eventKind: 'security-alert-digest', cycleId: 'c' });
    expect(trigger.log.warn).toHaveBeenCalledTimes(2);
  });

  test('a grouped trigger drops ineligible rows, and the cycle with them', async () => {
    const trigger = createTrigger('slack', 'simple', { securitymode: 'digest', group: 'payments' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockRejectedValue(new Error('down'));
    const member = createContainer('c1', { labels: { 'dd.group': 'payments' } });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([member]);
    await trigger.handleSecurityAlertEvent({
      containerName: 'c1',
      container: member,
      cycleId: 'cycle-1',
    });
    expect(trigger.securityDigestBuffer.get('cycle-1').size).toBe(1);

    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(trigger.securityDigestBuffer.has('cycle-1')).toBe(true);

    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c1', { labels: { 'dd.group': 'media' } }),
    ]);
    await trigger.handleSecurityScanCycleCompleteEvent({ cycleId: 'cycle-1', scannedCount: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(trigger.securityDigestBuffer.has('cycle-1')).toBe(false);
  });
});

describe('update digest flush', () => {
  const buffered = async (trigger: any, ...ids: string[]) => {
    for (const id of ids) {
      await trigger.handleContainerReportDigest(report(createContainer(id)));
    }
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue(
      ids.map((id) => createContainer(id)),
    );
  };

  test('says so when the buffer is empty', async () => {
    const trigger = createTrigger('slack', 'digest');
    await trigger.flushDigestBuffer();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Digest cron fired — buffer empty, nothing to send',
    );
  });

  test('says so when retention evicted everything', async () => {
    const trigger = createTrigger('slack', 'digest');
    await buffered(trigger, 'c1');
    trigger.bufferEntryRetentionMs = 1;
    trigger.digestBufferUpdatedAt.set('c1', 0);
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Digest cron fired — no buffered updates remain after eviction',
    );
  });

  test('says so when revalidation drops every entry', async () => {
    const trigger = createTrigger('slack', 'digest');
    await buffered(trigger, 'c1');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([
      createContainer('c1', { updateAvailable: false }),
    ]);
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).not.toHaveBeenCalled();
    expect(trigger.digestBuffer.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Digest cron fired — no buffered updates remain after revalidation',
    );
  });

  test('an entry whose current state was already digested is evicted, not sent', async () => {
    const trigger = createTrigger('slack', 'digest');
    await buffered(trigger, 'c1');
    trigger.recordNotifiedForResult(createContainer('c1'), 'update-available-digest');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.flushDigestBuffer();
    expect(send).not.toHaveBeenCalled();
    expect(trigger.digestBuffer.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Evicting c1 from digest buffer at flush (its current state was already digested)',
    );
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Digest cron fired — every buffered update was already digested',
    );
  });

  test('a second flush is refused while one is in flight, and the guard resets afterwards', async () => {
    const trigger = createTrigger('slack', 'digest');
    await buffered(trigger, 'c1');
    let finish: (() => void) | undefined;
    const send = vi.spyOn(trigger, 'triggerBatch').mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const first = trigger.flushDigestBuffer();
    await flush();
    await trigger.flushDigestBuffer();
    expect(trigger.log.debug).toHaveBeenCalledWith('Digest flush already in progress');
    expect(send).toHaveBeenCalledTimes(1);
    finish?.();
    await first;
    expect(trigger.isDigestFlushInProgress).toBe(false);
    expect(trigger.digestBuffer.size).toBe(0);
    expect(mockTriggerInc).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success' }));
  });

  test('a failed send keeps the buffer, audits the failure and reports it', async () => {
    const trigger = createTrigger('slack', 'digest');
    await buffered(trigger, 'c1');
    vi.spyOn(trigger, 'triggerBatch').mockRejectedValue(new Error('smtp down'));
    await trigger.flushDigestBuffer();
    expect(trigger.digestBuffer.size).toBe(1);
    expect(trigger.log.warn).toHaveBeenCalledWith('Digest flush failed (smtp down)');
    expect(mockTriggerInc).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        action: 'notification-delivery-failed',
        containerName: 'test_app-c1',
        containerImage: 'library/app',
        fromVersion: '1.0',
        toVersion: '2.0',
        triggerName: trigger.getId(),
        status: 'error',
        details: 'smtp down',
      }),
    );
    expect(trigger.isDigestFlushInProgress).toBe(false);
  });

  test('flush logs the buffered entry and the evictions of a digest report', async () => {
    const trigger = createTrigger('slack', 'digest');
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    expect(trigger.log.debug).toHaveBeenCalledWith('Buffered c1 for digest (1 buffered)');
    await trigger.handleContainerReportDigest(
      report(createContainer('c1', { updateAvailable: false })),
    );
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Evicted c1 from digest buffer (update no longer available)',
    );
    trigger.log.debug.mockClear();
    await trigger.handleContainerReportDigest(
      report(createContainer('c1', { updateAvailable: false })),
    );
    expect(trigger.log.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('update no longer available'),
    );
  });

  test('a digest report records why it was not buffered', async () => {
    const major = createTrigger('slack', 'digest', { threshold: 'major-only' });
    await major.handleContainerReportDigest(report(createContainer('c1')));
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { reason: 'threshold-not-met', detail: 'threshold=major-only' },
    ]);

    const excluded = createTrigger('slack', 'digest');
    await excluded.handleContainerReportDigest(
      report(createContainer('c2', { notificationTriggerExclude: excluded.getId() })),
    );
    expect(excluded.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('Trigger conditions not met for c2 => ignore (category=notification'),
    );

    const noted = createTrigger('slack', 'digest', { once: true });
    noted.recordNotifiedForResult(createContainer('c3'), 'update-available-digest');
    await noted.handleContainerReportDigest(report(createContainer('c3')));
    expect(noted.log.debug).toHaveBeenCalledWith(
      'Skipping update-available digest buffer for c3 (once=true, updateAvailable=true, alreadyBuffered=true)',
    );
  });

  test('a global manual mode keeps an action digest from buffering', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = createTrigger('command', 'digest');
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    expect(trigger.digestBuffer.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic digest actions => ignore',
    );
    await trigger.flushDigestBuffer();
  });
});

describe('batch handling', () => {
  test('the retry buffer is only consulted for a pure batch trigger with something buffered', () => {
    const mixed = createTrigger('slack', 'batch+digest');
    mixed.batchRetryBuffer.set('c1', createContainer('c1'));
    expect(mixed.getBatchRetryContainers([])).toEqual([]);

    const pure = createTrigger('slack', 'batch');
    const pruneSpy = vi.spyOn(pure, 'pruneBatchRetryBuffer');
    expect(pure.getBatchRetryContainers([])).toEqual([]);
    expect(pruneSpy).not.toHaveBeenCalled();
    pure.batchRetryBuffer.set('c1', createContainer('c1'));
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    expect(pure.getBatchRetryContainers([]).map((c: any) => c.id)).toEqual(['c1']);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
  });

  test('a failed batch is only parked for retry by a pure batch trigger', async () => {
    const pure = createTrigger('slack', 'batch');
    vi.spyOn(pure, 'triggerBatch').mockRejectedValue(new Error('down'));
    await pure.handleContainerReports([report(createContainer('c1'))]);
    expect([...pure.batchRetryBuffer.keys()]).toEqual(['c1']);
    expect(mockTriggerInc).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));

    const mixed = createTrigger('slack', 'batch+digest');
    vi.spyOn(mixed, 'triggerBatch').mockRejectedValue(new Error('down'));
    await mixed.handleContainerReports([report(createContainer('c1'))]);
    expect(mixed.batchRetryBuffer.size).toBe(0);
  });

  test('a repeated batch failure is warned once and then suppressed', async () => {
    const trigger = createTrigger('slack', 'batch');
    vi.spyOn(trigger, 'triggerBatch').mockRejectedValue(new Error('down'));
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(trigger.log.warn).toHaveBeenCalledTimes(1);
    expect(trigger.log.warn).toHaveBeenCalledWith('Error (down)');
    expect(trigger.log.debug).toHaveBeenCalledWith('Suppressed repeated error (down)');
  });

  test('a successful retry clears the retry entry', async () => {
    const trigger = createTrigger('slack', 'batch');
    const send = vi
      .spyOn(trigger, 'triggerBatch')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(undefined);
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(trigger.batchRetryBuffer.size).toBe(1);
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([createContainer('c1')]);
    await trigger.handleContainerReports([]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(trigger.batchRetryBuffer.size).toBe(0);
  });

  test('a disabled rule logs every report that has an update and records the skip', async () => {
    const trigger = createTrigger('slack', 'batch');
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    } as any);
    await trigger.handleContainerReports([
      report(createContainer('c1')),
      report(createContainer('c2', { updateAvailable: false })),
    ]);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Skipping update-available notification for test_app-c1 (rule-disabled)',
    );
    expect(trigger.log.debug).not.toHaveBeenCalledWith(expect.stringContaining('test_app-c2'));
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { containerId: 'c1', reason: 'rule-disabled', detail: 'rule-disabled' },
    ]);
  });

  test('a global manual mode keeps an action batch from running', async () => {
    mockGetUpdateMode.mockReturnValue('manual');
    const trigger = createTrigger('command', 'batch');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(send).not.toHaveBeenCalled();
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Global update mode does not allow automatic batch actions => ignore',
    );
  });

  test('records the audit entry fields for a failed batch even without an update kind', () => {
    const trigger = createTrigger('slack', 'batch');
    trigger.recordBatchDeliveryFailure([{ id: 'c1', name: 'n', watcher: 'w' } as any], 'oops');
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        containerName: 'w_n',
        fromVersion: undefined,
        toVersion: undefined,
        details: 'oops',
      }),
    );
  });

  test('the blocked-audit dedup key is the notification key, and the audit is stamped', () => {
    const trigger = createTrigger('command', 'simple');
    trigger.emitAutoUpdateBlockedAuditOnTransition(
      createContainer('c1'),
      'admission-blocked',
      'busy',
    );
    expect([...trigger.autoUpdateBlockedSeen]).toEqual(['c1|admission-blocked']);
    expect(auditStore.insertAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: '',
        action: 'auto-update-blocked',
        containerName: 'test_app-c1',
        triggerName: trigger.getId(),
        status: 'info',
        details: 'admission-blocked: busy',
      }),
    );
    trigger.emitAutoUpdateBlockedAuditOnTransition(
      createContainer('c1'),
      'admission-blocked',
      'busy',
    );
    expect(auditStore.insertAudit).toHaveBeenCalledTimes(1);
  });
});

describe('preview containers', () => {
  const expected: Array<[string, unknown]> = [
    ['update-available', undefined],
    ['update-applied', { kind: 'update-applied' }],
    [
      'update-failed',
      { kind: 'update-failed', error: 'Example update failure', rollbackAttempted: true },
    ],
    [
      'security-alert',
      {
        kind: 'security-alert',
        details: '1 critical vulnerability',
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
        blockingCount: 1,
      },
    ],
    [
      'agent-disconnect',
      { kind: 'agent-disconnect', agentName: 'preview-agent', reason: 'Connection timed out' },
    ],
    ['agent-reconnect', { kind: 'agent-reconnect', agentName: 'preview-agent' }],
    [
      'container-unhealthy',
      { kind: 'container-unhealthy', health: 'unhealthy', previousHealth: 'healthy' },
    ],
    ['container-stopped', { kind: 'container-stopped', exitCode: 0 }],
    ['container-exited', { kind: 'container-exited', exitCode: 1 }],
    [
      'container-oom-killed',
      { kind: 'container-oom-killed', exitCode: 137, reason: 'out of memory' },
    ],
    [
      'container-restart-loop',
      { kind: 'container-restart-loop', exitCode: 1, restartCount: 3, windowSeconds: 300 },
    ],
    [
      'auth-abuse',
      {
        kind: 'auth-abuse',
        scope: 'ip',
        source: '203.0.113.7',
        failedAttempts: 25,
        windowSeconds: 900,
        lockoutSeconds: 900,
      },
    ],
    [
      'agent-version-mismatch',
      {
        kind: 'agent-version-mismatch',
        agentName: 'preview-agent',
        agentVersion: '1.8.0',
        controllerVersion: '1.9.0',
        difference: 'minor',
      },
    ],
    [
      'maturity-cleared',
      { kind: 'maturity-cleared', pendingSince: '2026-01-01T00:00:00.000Z', minAgeDays: 7 },
    ],
    [
      'update-pending-approval',
      {
        kind: 'update-pending-approval',
        approvalId: 'preview-approval',
        approvalUrl: 'https://drydock.example.com/approvals?id=preview-approval',
        fromRef: '1.0.0',
        toRef: '1.1.0',
      },
    ],
  ];

  test.each(expected)('the %s preview carries its sample event', (ruleId, event) => {
    const trigger = createTrigger('slack');
    expect(trigger.buildNotificationPreviewContainer(ruleId).notificationEvent).toStrictEqual(
      event,
    );
  });

  test('the second preview container is a distinct container', () => {
    const trigger = createTrigger('slack');
    expect(
      trigger.previewNotificationTemplates('update-available', { batchTitle: '${containers}' })
        .batchTitle,
    ).toContain('"id":"drydock-preview-2","name":"drydock-preview-2"');
  });

  test('preview and render fall back to an empty template when nothing is configured', () => {
    const trigger = createTrigger('slack', 'simple', {
      simpletitle: undefined,
      simplebody: undefined,
      batchtitle: undefined,
    });
    expect(trigger.previewNotificationTemplates('update-available')).toEqual({
      simpleTitle: '',
      simpleBody: '',
      batchTitle: '',
    });
    expect(trigger.renderSimpleTitle(createContainer('c1'))).toBe('');
    expect(trigger.renderSimpleBody(createContainer('c1'))).toBe('');
    expect(trigger.renderBatchTitle([createContainer('c1')])).toBe('');
    expect(trigger.renderBatchTitle([])).toBe('');
  });

  test('batch titles are chosen by the first container event kind', () => {
    const trigger = createTrigger('slack', 'batch');
    const failed = {
      ...createContainer('c1'),
      notificationEvent: { kind: 'update-failed' },
    };
    expect(trigger.renderBatchTitle([failed, createContainer('c2')])).toBe('2 updates failed');
    expect(trigger.renderBatchTitle([createContainer('c2'), failed])).toBe('2 updates');
  });
});

describe('template container', () => {
  test('trims the watcher, agent and server name when deriving the notification labels', () => {
    mockGetAgents.mockReturnValue([{}]);
    const trigger = createTrigger('slack');
    const base = createContainer('c1');
    expect(
      trigger.getTemplateContainer({ ...base, watcher: '  edge-host  ' }).notificationWatcherSuffix,
    ).toBe(' (edge-host)');
    expect(
      trigger.getTemplateContainer({ ...base, agent: '  edge  ' }).notificationAgentPrefix,
    ).toBe('[edge] ');
    expect(
      trigger.getNotificationWatcherSuffix(
        { ...base, watcher: 'Controller' },
        '[x] ',
        '  controller  ',
      ),
    ).toBe('');
    expect(
      trigger.getNotificationWatcherSuffix({ ...base, watcher: 'Controller' }, '', 'controller'),
    ).toBe(' (Controller)');
  });

  test('release notes without a string body are passed through untouched', () => {
    const trigger = createTrigger('slack');
    const releaseNotes = { title: 'No body', url: 'https://x' };
    const rendered = trigger.getTemplateContainer(
      createContainer('c1', { result: { tag: '2.0', releaseNotes } }),
    );
    expect(rendered.result.releaseNotes).toBe(releaseNotes);

    const long = trigger.getTemplateContainer(
      createContainer('c1', {
        result: { tag: '2.0', releaseNotes: { title: 't', body: 'x'.repeat(501) } },
      }),
    );
    expect(long.result.releaseNotes.body).toBe(`${'x'.repeat(500)}...`);
    const exact = trigger.getTemplateContainer(
      createContainer('c1', {
        result: { tag: '2.0', releaseNotes: { title: 't', body: 'x'.repeat(500) } },
      }),
    );
    expect(exact.result.releaseNotes.body).toBe('x'.repeat(500));
  });
});

describe('default notification templates', () => {
  const web = (notificationEvent: unknown, extra: Record<string, unknown> = {}) =>
    createContainer('c1', {
      name: 'web',
      watcher: 'local',
      notificationEvent,
      result: { tag: '2.0', digest: 'sha256:abc', link: 'https://example.test/r' },
      ...extra,
    });

  const simple: Array<[string, Record<string, unknown>, string, string]> = [
    [
      'update-applied',
      {},
      'Container web updated successfully',
      'Container web updated successfully',
    ],
    [
      'update-failed',
      { error: 'boom' },
      'Container web update failed',
      'Container web update failed: boom',
    ],
    ['update-failed', {}, 'Container web update failed', 'Container web update failed'],
    [
      'security-alert',
      { details: 'CVE-1', blockingCount: 2 },
      'Security alert for container web',
      'Security alert for container web (2 blocking vulnerabilities)\nCVE-1',
    ],
    ['security-alert', {}, 'Security alert for container web', 'Security alert for container web'],
    [
      'agent-disconnect',
      { agentName: 'edge', reason: 'lost' },
      'Agent edge disconnected',
      'Agent edge disconnected: lost',
    ],
    [
      'agent-disconnect',
      { agentName: 'edge' },
      'Agent edge disconnected',
      'Agent edge disconnected',
    ],
    ['agent-reconnect', { agentName: 'edge' }, 'Agent edge reconnected', 'Agent edge reconnected'],
    [
      'container-unhealthy',
      { previousHealth: 'healthy' },
      'Container web is unhealthy',
      'Container web has entered the unhealthy state (was healthy)',
    ],
    [
      'container-unhealthy',
      {},
      'Container web is unhealthy',
      'Container web has entered the unhealthy state',
    ],
    [
      'container-stopped',
      { reason: 'signal' },
      'Container web stopped',
      'Container web stopped (signal)',
    ],
    ['container-stopped', {}, 'Container web stopped', 'Container web stopped'],
    [
      'container-exited',
      { exitCode: 3 },
      'Container web exited unexpectedly',
      'Container web exited with a non-zero exit code (3)',
    ],
    [
      'container-exited',
      {},
      'Container web exited unexpectedly',
      'Container web exited with a non-zero exit code',
    ],
    [
      'container-oom-killed',
      { exitCode: 137 },
      'Container web was OOM killed',
      'Container web was killed for running out of memory (exit code 137)',
    ],
    [
      'container-oom-killed',
      {},
      'Container web was OOM killed',
      'Container web was killed for running out of memory',
    ],
    [
      'container-restart-loop',
      { restartCount: 3, windowSeconds: 300, exitCode: 1 },
      'Container web is in a restart loop',
      'Container web crashed 3 times in 300 seconds (last exit code 1)',
    ],
    [
      'container-restart-loop',
      { restartCount: 3, windowSeconds: 300 },
      'Container web is in a restart loop',
      'Container web crashed 3 times in 300 seconds',
    ],
    [
      'auth-abuse',
      { scope: 'ip', source: '1.2.3.4', failedAttempts: 5, windowSeconds: 60, lockoutSeconds: 120 },
      'Repeated failed logins from 1.2.3.4',
      'Source 1.2.3.4 was locked out after 5 failed login attempts in 60 seconds. The lockout lasts 120 seconds.',
    ],
    [
      'auth-abuse',
      {
        scope: 'account',
        username: 'bob',
        failedAttempts: 5,
        windowSeconds: 60,
        lockoutSeconds: 120,
      },
      'Repeated failed logins',
      'Account bob was locked out after 5 failed login attempts in 60 seconds. The lockout lasts 120 seconds.',
    ],
    [
      'agent-version-mismatch',
      { agentName: 'edge', agentVersion: '1.0.0', controllerVersion: '2.0.0', difference: 'major' },
      'Agent edge version mismatch',
      'Agent edge runs 1.0.0 but the controller runs 2.0.0 (major difference)',
    ],
    [
      'maturity-cleared',
      { minAgeDays: 7 },
      'Update ready for container web',
      'Container web can now be updated to 2.0: the maturity period has passed (7 day minimum)',
    ],
    [
      'maturity-cleared',
      {},
      'Update ready for container web',
      'Container web can now be updated to 2.0: the maturity period has passed',
    ],
    [
      'update-pending-approval',
      { fromRef: '1.0', toRef: '2.0', approvalUrl: 'https://x/a' },
      'Update awaiting approval for container web',
      'Container web has an update awaiting approval: 1.0 to 2.0\nhttps://x/a',
    ],
    [
      'update-pending-approval',
      {},
      'Update awaiting approval for container web',
      'Container web has an update awaiting approval',
    ],
  ];

  test.each(simple)('%s %j renders its title and body', (kind, fields, title, body) => {
    const trigger = createTrigger('slack', 'simple', {
      simpletitle: undefined,
      simplebody: undefined,
    });
    const container = web({ kind, ...fields });
    expect(trigger.renderSimpleTitle(container)).toBe(title);
    expect(trigger.renderSimpleBody(container)).toBe(body);
  });

  test('a maturity body falls back to the digest and names the security fast lane', () => {
    const trigger = createTrigger('slack', 'simple', { simplebody: undefined });
    const body = trigger.renderSimpleBody(
      web(
        { kind: 'maturity-cleared' },
        { result: { digest: 'sha256:abc' }, securityFastLane: { fixedCount: 2 } },
      ),
    );
    expect(body).toBe(
      'Container web can now be updated to sha256:abc: the maturity period has passed (security fast lane: fixes 2 critical or high vulnerabilities)',
    );
  });

  test.each([
    ['update-applied', '2 updates applied'],
    ['update-failed', '2 updates failed'],
    ['security-alert', '2 security alerts'],
    ['container-unhealthy', '2 containers became unhealthy'],
    ['container-stopped', '2 containers stopped'],
    ['container-exited', '2 containers exited unexpectedly'],
    ['container-oom-killed', '2 containers were OOM killed'],
    ['container-restart-loop', '2 containers are in a restart loop'],
    ['maturity-cleared', '2 updates ready to apply'],
    ['update-pending-approval', '2 updates awaiting approval'],
  ])('a batch of %s titles itself', (kind, title) => {
    const trigger = createTrigger('slack', 'batch', { batchtitle: undefined });
    expect(trigger.renderBatchTitle([web({ kind }), web({ kind })])).toBe(title);
  });
});

describe('remaining decisions', () => {
  test('digest routing warnings are keyed by the rule reason', () => {
    const trigger = createTrigger('slack', 'digest');
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'rule-disabled',
    } as any);
    trigger.getUpdateAvailableAutoTriggerDispatchDecision();
    vi.mocked(notificationStore.getTriggerDispatchDecisionForRule).mockReturnValue({
      enabled: false,
      reason: 'excluded-from-allow-list',
    } as any);
    trigger.getUpdateAvailableAutoTriggerDispatchDecision();
    expect(trigger.log.warn).toHaveBeenCalledTimes(2);
  });

  test('the per-container logger is scoped by full name', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerReport(report(createContainer('c1')));
    expect(trigger.log.child).toHaveBeenCalledWith({ container: 'test_app-c1' });
  });

  test('the simple threshold defaults to all and is lower-cased', () => {
    const trigger = createTrigger('slack', 'simple', { threshold: undefined });
    expect(trigger.getSimpleModeThreshold()).toBe('all');
    trigger.configuration.threshold = 'Minor-Only';
    expect(trigger.getSimpleModeThreshold()).toBe('minor-only');
  });

  test('only a notification trigger with a group is group-routed', () => {
    const command = createTrigger('command', 'simple', { group: 'payments' });
    expect(command.hasNotificationGroup()).toBe(false);
    expect(createTrigger('slack').hasNotificationGroup()).toBe(false);
    expect(createTrigger('slack', 'simple', { group: 'payments' }).hasNotificationGroup()).toBe(
      true,
    );
  });

  test('group routing asks the rule with the permissive defaults and honours the threshold', () => {
    const trigger = createTrigger('slack', 'simple', {
      group: 'payments',
      threshold: 'major-only',
    });
    const member = createContainer('c1', { labels: { 'dd.group': 'payments' } });
    expect(trigger.isGroupRoutedNotificationEligible(member, 'update-available')).toBe(false);
    expect(trigger.isGroupRoutedNotificationEligible(member, 'update-failed', true)).toBe(true);
    expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
      'update-failed',
      trigger.getId(),
      expect.objectContaining({ allowAllWhenNoTriggers: true, defaultWhenRuleMissing: true }),
    );
    expect(trigger.isGroupRoutedNotificationEligible(undefined, 'update-failed')).toBe(false);
    expect(
      createTrigger('slack').isGroupRoutedNotificationEligible(undefined, 'update-failed'),
    ).toBe(true);
  });

  test('reasons list every excluded group entry and the missing lists', () => {
    const command = createTrigger('command');
    const id = command.getId();
    const container = createContainer('c1', {
      groupPolicy: {
        id: 'p1',
        group: 'payments',
        revision: 1,
        updatePolicy: {},
        actions: { exclude: [id, `${id}:minor-only`] },
      },
    });
    expect(command.getMustTriggerDecision(container).reason).toBe(
      `group policy 'payments' excludes this trigger (${id},${id}:minor-only), triggerInclude=<none>`,
    );

    const oninclude = createTrigger('slack', 'simple', { auto: 'oninclude' });
    expect(oninclude.getMustTriggerDecision(createContainer('c1'))).toEqual({
      allowed: false,
      reason:
        'category=notification, triggerInclude=<none>, triggerExclude=<none>, included=false, excluded=false',
    });
  });

  test('a batch below the threshold records the threshold as the skip detail', async () => {
    const trigger = createTrigger('slack', 'batch', { threshold: 'major-only' });
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    await trigger.handleContainerReports([report(createContainer('c1'))]);
    expect(send).not.toHaveBeenCalled();
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { containerId: 'c1', reason: 'threshold-not-met', detail: 'threshold=major-only' },
    ]);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Threshold not reached => ignore (threshold=major-only, updateKind=tag, semverDiff=minor)',
    );
  });

  test('a digest below the threshold records the threshold as the skip detail', async () => {
    const trigger = createTrigger('slack', 'digest', { threshold: 'major-only' });
    await trigger.handleContainerReportDigest(report(createContainer('c1')));
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { containerId: 'c1', reason: 'threshold-not-met', detail: 'threshold=major-only' },
    ]);
  });

  test('a retry whose update was just applied is dropped from the retry buffer', () => {
    const trigger = createTrigger('slack', 'batch');
    const container = createContainer('c1');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([container]);
    trigger.batchRetryBuffer.set('c1', container);
    trigger.recentlyAppliedContainerKeys.set('c1', Date.now());
    expect(trigger.getBatchRetryContainers([])).toEqual([]);
    expect(trigger.batchRetryBuffer.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Suppressing batch retry for c1: update just applied, waiting for watcher confirmation',
    );
  });

  test('a retry whose container left the store is dropped', () => {
    const trigger = createTrigger('slack', 'batch');
    trigger.batchRetryBuffer.set('gone', createContainer('gone'));
    expect(trigger.getBatchRetryContainers([])).toEqual([]);
    expect(trigger.batchRetryBuffer.size).toBe(0);
  });
});
