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
  getTriggerCounter: () => ({ inc: vi.fn() }),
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

import { enqueueOutboxEntry } from '../../store/notification-outbox.js';
import { getNotificationEvent } from './Trigger.js';

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const withEvent = (notificationEvent: unknown) => ({ notificationEvent }) as any;

describe('getNotificationEvent', () => {
  test('returns undefined without an object notificationEvent', () => {
    expect(getNotificationEvent({} as any)).toBeUndefined();
    expect(getNotificationEvent({ notificationEvent: 'update-applied' } as any)).toBeUndefined();
    expect(getNotificationEvent({ notificationEvent: null } as any)).toBeUndefined();
    expect(getNotificationEvent(withEvent({ kind: 'nonsense' }))).toBeUndefined();
  });

  test('update-applied only keeps selfUpdate when it is literally true', () => {
    expect(
      getNotificationEvent(withEvent({ kind: 'update-applied', selfUpdate: true })),
    ).toStrictEqual({ kind: 'update-applied', selfUpdate: true });
    expect(
      getNotificationEvent(withEvent({ kind: 'update-applied', selfUpdate: 1 })),
    ).toStrictEqual({
      kind: 'update-applied',
    });
  });

  test('update-failed keeps the error and selfUpdate flag', () => {
    expect(
      getNotificationEvent(withEvent({ kind: 'update-failed', error: 'boom', selfUpdate: true })),
    ).toStrictEqual({ kind: 'update-failed', error: 'boom', selfUpdate: true });
    expect(
      getNotificationEvent(withEvent({ kind: 'update-failed', error: '', selfUpdate: 'x' })),
    ).toStrictEqual({ kind: 'update-failed', error: undefined });
  });

  test('security-alert keeps every field and drops malformed ones', () => {
    const summary = { unknown: 0, low: 1, medium: 2, high: 3, critical: 4 };
    expect(
      getNotificationEvent(
        withEvent({ kind: 'security-alert', details: 'd', status: 's', summary, blockingCount: 7 }),
      ),
    ).toStrictEqual({
      kind: 'security-alert',
      details: 'd',
      status: 's',
      summary,
      blockingCount: 7,
    });
    expect(
      getNotificationEvent(
        withEvent({
          kind: 'security-alert',
          details: '',
          status: 5,
          summary: 'x',
          blockingCount: Number.NaN,
        }),
      ),
    ).toStrictEqual({
      kind: 'security-alert',
      details: undefined,
      status: undefined,
      summary: undefined,
      blockingCount: undefined,
    });
  });

  test('container-unhealthy keeps previousHealth', () => {
    expect(
      getNotificationEvent(withEvent({ kind: 'container-unhealthy', previousHealth: 'healthy' })),
    ).toStrictEqual({ kind: 'container-unhealthy', previousHealth: 'healthy' });
  });

  test.each([
    'container-stopped',
    'container-exited',
    'container-oom-killed',
    'container-restart-loop',
  ])('%s keeps its numeric and text fields', (kind) => {
    expect(
      getNotificationEvent(
        withEvent({ kind, exitCode: 137, reason: 'oom', restartCount: 3, windowSeconds: 300 }),
      ),
    ).toStrictEqual({ kind, exitCode: 137, reason: 'oom', restartCount: 3, windowSeconds: 300 });
  });

  test('auth-abuse keeps scope, subject and counters, defaulting counters to 0', () => {
    expect(
      getNotificationEvent(
        withEvent({
          kind: 'auth-abuse',
          scope: 'ip',
          source: '203.0.113.9',
          username: 'bob',
          failedAttempts: 4,
          windowSeconds: 60,
          lockoutSeconds: 120,
        }),
      ),
    ).toStrictEqual({
      kind: 'auth-abuse',
      scope: 'ip',
      source: '203.0.113.9',
      username: 'bob',
      failedAttempts: 4,
      windowSeconds: 60,
      lockoutSeconds: 120,
    });
    expect(getNotificationEvent(withEvent({ kind: 'auth-abuse', scope: 'other' }))).toStrictEqual({
      kind: 'auth-abuse',
      scope: 'account',
      source: undefined,
      username: undefined,
      failedAttempts: 0,
      windowSeconds: 0,
      lockoutSeconds: 0,
    });
  });

  test('agent-version-mismatch keeps major and patch, and defaults to minor and unknown', () => {
    const base = { kind: 'agent-version-mismatch', agentName: 'edge', agentVersion: '1.0.0' };
    expect(
      getNotificationEvent(withEvent({ ...base, controllerVersion: '2.0.0', difference: 'major' })),
    ).toStrictEqual({ ...base, controllerVersion: '2.0.0', difference: 'major' });
    expect(
      getNotificationEvent(withEvent({ ...base, controllerVersion: '1.0.1', difference: 'patch' })),
    ).toStrictEqual({ ...base, controllerVersion: '1.0.1', difference: 'patch' });
    expect(
      getNotificationEvent(withEvent({ ...base, controllerVersion: '1.1.0', difference: 'minor' })),
    ).toStrictEqual({ ...base, controllerVersion: '1.1.0', difference: 'minor' });
    expect(
      getNotificationEvent(
        withEvent({ kind: 'agent-version-mismatch', agentName: 'edge', difference: 'weird' }),
      ),
    ).toStrictEqual({
      kind: 'agent-version-mismatch',
      agentName: 'edge',
      agentVersion: 'unknown',
      controllerVersion: 'unknown',
      difference: 'minor',
    });
    expect(
      getNotificationEvent(withEvent({ kind: 'agent-version-mismatch', difference: 'major' })),
    ).toBeUndefined();
  });

  test('maturity-cleared and update-pending-approval keep their fields', () => {
    expect(
      getNotificationEvent(
        withEvent({
          kind: 'maturity-cleared',
          pendingSince: '2026-01-01',
          minAgeDays: 7,
          clockSource: 'observed',
        }),
      ),
    ).toStrictEqual({
      kind: 'maturity-cleared',
      pendingSince: '2026-01-01',
      minAgeDays: 7,
      clockSource: 'observed',
    });
    expect(
      getNotificationEvent(
        withEvent({
          kind: 'update-pending-approval',
          approvalId: 'a1',
          approvalUrl: 'https://x/a1',
          fromRef: '1',
          toRef: '2',
        }),
      ),
    ).toStrictEqual({
      kind: 'update-pending-approval',
      approvalId: 'a1',
      approvalUrl: 'https://x/a1',
      fromRef: '1',
      toRef: '2',
    });
  });

  test('agent events keep the reason for a disconnect only', () => {
    expect(
      getNotificationEvent(
        withEvent({ kind: 'agent-disconnect', agentName: 'edge', reason: 'lost' }),
      ),
    ).toStrictEqual({ kind: 'agent-disconnect', agentName: 'edge', reason: 'lost' });
    expect(
      getNotificationEvent(
        withEvent({ kind: 'agent-reconnect', agentName: 'edge', reason: 'ignored' }),
      ),
    ).toStrictEqual({ kind: 'agent-reconnect', agentName: 'edge', reason: undefined });
    expect(
      getNotificationEvent(withEvent({ kind: 'agent-disconnect', reason: 'no name' })),
    ).toBeUndefined();
    expect(
      getNotificationEvent(withEvent({ kind: 'agent-other', agentName: 'edge' })),
    ).toBeUndefined();
  });
});

describe('synthetic event containers', () => {
  const dispatched = async (trigger: any, run: () => Promise<unknown>) => {
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await run();
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    return send.mock.calls[0][0];
  };

  test('agent disconnect container', async () => {
    const trigger = createTrigger('slack');
    const sent = await dispatched(trigger, () =>
      trigger.handleAgentDisconnectedEvent({ agentName: 'edge1', reason: 'lost' }),
    );
    expect(sent).toStrictEqual({
      id: 'agent-edge1',
      name: 'edge1',
      displayName: 'edge1',
      displayIcon: 'mdi:server-network-off',
      status: 'disconnected',
      watcher: 'agent',
      image: {
        id: 'agent-image-edge1',
        registry: { name: 'agent', url: 'agent://local' },
        name: 'edge1',
        tag: { value: 'disconnected', semver: false },
        digest: { watch: false },
        architecture: 'unknown',
        os: 'unknown',
      },
      updateAvailable: false,
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
      error: { message: 'lost' },
      notificationEvent: { kind: 'agent-disconnect', agentName: 'edge1', reason: 'lost' },
    });
  });

  test('agent disconnect without a reason carries no error', async () => {
    const trigger = createTrigger('slack');
    const sent = await dispatched(trigger, () =>
      trigger.handleAgentDisconnectedEvent({ agentName: 'edge1' }),
    );
    expect(sent.error).toBeUndefined();
    expect(sent.notificationEvent.reason).toBeUndefined();
  });

  test('agent reconnect container never carries a reason', async () => {
    const trigger = createTrigger('slack');
    const sent = await dispatched(trigger, () =>
      trigger.handleAgentConnectedEvent({ agentName: 'edge1', reconnected: true }),
    );
    expect(sent).toMatchObject({
      id: 'agent-edge1',
      displayIcon: 'mdi:server-network',
      status: 'connected',
      watcher: 'agent',
      image: { tag: { value: 'connected', semver: false } },
      notificationEvent: { kind: 'agent-reconnect', agentName: 'edge1' },
    });
    expect(sent.notificationEvent.reason).toBeUndefined();
    expect(sent.error).toBeUndefined();
  });

  test('a first connection is not announced', async () => {
    const trigger = createTrigger('slack');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleAgentConnectedEvent({ agentName: 'edge1', reconnected: false });
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  test('agent version mismatch container', async () => {
    const trigger = createTrigger('slack');
    const sent = await dispatched(trigger, () =>
      trigger.handleAgentVersionMismatchEvent({
        agentName: 'edge1',
        agentVersion: '1.8.0',
        controllerVersion: '1.9.0',
        difference: 'minor',
      }),
    );
    expect(sent).toMatchObject({
      id: 'agent-edge1',
      displayIcon: 'mdi:server-network-off',
      status: 'connected',
      watcher: 'agent',
      notificationEvent: {
        kind: 'agent-version-mismatch',
        agentName: 'edge1',
        agentVersion: '1.8.0',
        controllerVersion: '1.9.0',
        difference: 'minor',
      },
    });
  });

  test.each([
    [{ scope: 'ip', source: '203.0.113.9', username: 'bob' }, 'agent-auth-ip-203.0.113.9'],
    [{ scope: 'ip', username: 'bob' }, 'agent-auth-ip-unknown'],
    [{ scope: 'account', username: 'bob', source: '203.0.113.9' }, 'agent-auth-account-bob'],
    [{ scope: 'account', source: '203.0.113.9' }, 'agent-auth-account-unknown'],
  ])('auth abuse container for %j has id %s', async (payload, expectedId) => {
    const trigger = createTrigger('slack');
    const sent = await dispatched(trigger, () =>
      trigger.handleAuthAbuseEvent({
        ...(payload as any),
        failedAttempts: 5,
        windowSeconds: 60,
        lockoutSeconds: 120,
      }),
    );
    expect(sent).toMatchObject({
      id: expectedId,
      name: 'authentication',
      displayName: 'Authentication',
      displayIcon: 'mdi:shield-alert',
      watcher: 'auth',
      notificationEvent: {
        kind: 'auth-abuse',
        scope: (payload as any).scope,
        source: (payload as any).source,
        username: (payload as any).username,
        failedAttempts: 5,
        windowSeconds: 60,
        lockoutSeconds: 120,
      },
    });
  });
});

describe('lifecycle event dispatch options', () => {
  const container = () =>
    createContainer('c1', {
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '1.1', semverDiff: 'minor' },
    });

  const cases: Array<[string, string, (t: any, c: any) => Promise<unknown>, boolean]> = [
    [
      'update-applied',
      'handleContainerUpdateAppliedEvent',
      (t, c) => t.handleContainerUpdateAppliedEvent({ containerName: c.name, container: c }),
      true,
    ],
    [
      'update-failed',
      'handleContainerUpdateFailedEvent',
      (t, c) =>
        t.handleContainerUpdateFailedEvent({ containerName: c.name, container: c, error: 'x' }),
      true,
    ],
    [
      'security-alert',
      'handleSecurityAlertEvent',
      (t, c) => t.handleSecurityAlertEvent({ containerName: c.name, container: c }),
      false,
    ],
    [
      'container-unhealthy',
      'handleContainerHealthTransitionEvent',
      (t, c) => t.handleContainerHealthTransitionEvent({ containerName: c.name, container: c }),
      true,
    ],
    [
      'container-exited',
      'handleContainerStateAlertEvent',
      (t, c) =>
        t.handleContainerStateAlertEvent({
          kind: 'container-exited',
          containerName: c.name,
          container: c,
        }),
      true,
    ],
    [
      'maturity-cleared',
      'handleMaturityGateClearedEvent',
      (t, c) => t.handleMaturityGateClearedEvent({ container: c, clearedAt: 'now' }),
      false,
    ],
    [
      'update-pending-approval',
      'handleApprovalPendingNotificationEvent',
      (t, c) =>
        t.handleApprovalPendingNotificationEvent({
          container: c,
          approvalId: 'a1',
          fromRef: '1',
          toRef: '2',
        }),
      false,
    ],
    [
      'agent-disconnect',
      'handleAgentDisconnectedEvent',
      (t) => t.handleAgentDisconnectedEvent({ agentName: 'edge' }),
      true,
    ],
    [
      'agent-reconnect',
      'handleAgentConnectedEvent',
      (t) => t.handleAgentConnectedEvent({ agentName: 'edge', reconnected: true }),
      true,
    ],
    [
      'auth-abuse',
      'handleAuthAbuseEvent',
      (t) =>
        t.handleAuthAbuseEvent({
          scope: 'ip',
          source: 'x',
          failedAttempts: 1,
          windowSeconds: 1,
          lockoutSeconds: 1,
        }),
      true,
    ],
    [
      'agent-version-mismatch',
      'handleAgentVersionMismatchEvent',
      (t) =>
        t.handleAgentVersionMismatchEvent({
          agentName: 'edge',
          agentVersion: '1',
          controllerVersion: '2',
          difference: 'major',
        }),
      true,
    ],
  ];

  test.each(cases)(
    '%s asks the rule with the permissive defaults (%s)',
    async (ruleId, _n, run) => {
      const trigger = createTrigger('slack');
      vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      await run(trigger, container());
      expect(notificationStore.isTriggerEnabledForRule).toHaveBeenCalledWith(
        ruleId,
        trigger.getId(),
        expect.objectContaining({
          allowAllWhenNoTriggers: true,
          defaultWhenRuleMissing: true,
          applyQuietHours: true,
          countSuppression: true,
        }),
      );
    },
  );

  test.each(cases)(
    '%s honours or skips the threshold as designed (%s)',
    async (ruleId, _n, run, skips) => {
      const trigger = createTrigger('slack', 'simple', { threshold: 'major-only' });
      const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
      await run(trigger, container());
      await flush();
      expect(send).toHaveBeenCalledTimes(skips ? 1 : 0);
      expect(ruleId).toBeTruthy();
    },
  );

  test('the state alert rules only ever reach notification triggers', async () => {
    const command = createTrigger('command');
    const send = vi.spyOn(command, 'trigger').mockResolvedValue(undefined);
    await command.handleContainerStateAlertEvent({
      kind: 'container-exited',
      containerName: 'n',
      container: container(),
    });
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(notificationStore.isTriggerEnabledForRule).not.toHaveBeenCalled();
  });
});

describe('dispatchContainerForEvent decisions', () => {
  const plain = () => createContainer('c1');

  test('lifecycle rules never reach an update-action trigger, but update-available does', async () => {
    const docker = createTrigger('docker');
    vi.spyOn(docker, 'trigger').mockResolvedValue(undefined);
    docker.getMustTriggerDecision = () => ({ allowed: true });
    expect(await docker.dispatchContainerForEvent('update-failed', plain(), {})).toBe(false);
    expect(await docker.dispatchContainerForEvent('update-available', plain(), {})).toBe(true);
  });

  test('returns false for notification-only rules on an action trigger', async () => {
    const command = createTrigger('command');
    expect(
      await command.dispatchContainerForEvent('container-exited', plain(), {
        notificationTriggersOnly: true,
      }),
    ).toBe(false);
  });

  test('returns false when the rule is disabled and records why', async () => {
    const trigger = createTrigger('slack');
    vi.mocked(notificationStore.isTriggerEnabledForRule).mockReturnValue(false);
    expect(await trigger.dispatchContainerForEvent('update-failed', plain(), {})).toBe(false);
    const { getNotificationSkipsSnapshot } = await import('../notification-skips.js');
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { reason: 'rule-disabled', detail: 'update-failed', containerId: 'c1' },
    ]);
  });

  test('returns false without a container', async () => {
    const trigger = createTrigger('slack');
    expect(await trigger.dispatchContainerForEvent('update-failed', undefined, {})).toBe(false);
  });

  test('returns false and records the threshold when it is not reached', async () => {
    const trigger = createTrigger('slack', 'simple', { threshold: 'MAJOR-ONLY' });
    expect(await trigger.dispatchContainerForEvent('update-failed', plain(), {})).toBe(false);
    const { getNotificationSkipsSnapshot } = await import('../notification-skips.js');
    expect(getNotificationSkipsSnapshot()).toMatchObject([
      { reason: 'threshold-not-met', detail: 'threshold=major-only' },
    ]);
  });

  test('a missing threshold means all', async () => {
    const trigger = createTrigger('slack');
    trigger.configuration.threshold = undefined;
    vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const unknownKind = createContainer('c1', {
      updateKind: { kind: 'unknown', semverDiff: 'unknown' },
    });
    expect(await trigger.dispatchContainerForEvent('update-failed', unknownKind, {})).toBe(true);
  });

  test('returns false when include/exclude denies the container', async () => {
    const trigger = createTrigger('slack');
    const excluded = createContainer('c1', { notificationTriggerExclude: trigger.getId() });
    expect(await trigger.dispatchContainerForEvent('update-failed', excluded, {})).toBe(false);
  });

  test('queues for a batch trigger and sends right away for a simple one', async () => {
    vi.useFakeTimers();
    try {
      const batch = createTrigger('slack', 'batch');
      const sendBatch = vi.spyOn(batch, 'triggerBatch').mockResolvedValue(undefined);
      const sendOne = vi.spyOn(batch, 'trigger').mockResolvedValue(undefined);
      expect(await batch.dispatchContainerForEvent('update-failed', plain(), {})).toBe(true);
      expect(sendBatch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
      expect(sendBatch).toHaveBeenCalledTimes(1);
      expect(sendOne).not.toHaveBeenCalled();

      const simple = createTrigger('slack', 'simple');
      const sendSimple = vi.spyOn(simple, 'trigger').mockResolvedValue(undefined);
      expect(await simple.dispatchContainerForEvent('update-failed', plain(), {})).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(sendSimple).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ['agent-disconnect', { kind: 'agent-disconnect', agentName: 'edge' }],
    ['agent-reconnect', { kind: 'agent-reconnect', agentName: 'edge' }],
    [
      'auth-abuse',
      { kind: 'auth-abuse', scope: 'ip', failedAttempts: 1, windowSeconds: 1, lockoutSeconds: 1 },
    ],
    [
      'agent-version-mismatch',
      {
        kind: 'agent-version-mismatch',
        agentName: 'edge',
        agentVersion: '1',
        controllerVersion: '2',
        difference: 'minor',
      },
    ],
  ])('%s is sent immediately even for a batch trigger', async (ruleId, notificationEvent) => {
    vi.useFakeTimers();
    try {
      const batch = createTrigger('slack', 'batch');
      const sendBatch = vi.spyOn(batch, 'triggerBatch').mockResolvedValue(undefined);
      const sendOne = vi.spyOn(batch, 'trigger').mockResolvedValue(undefined);
      await batch.dispatchContainerForEvent(
        ruleId,
        { ...plain(), notificationEvent },
        {
          skipThreshold: true,
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(sendOne).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(sendBatch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('a container with no notification event is still batched', async () => {
    vi.useFakeTimers();
    try {
      const batch = createTrigger('slack', 'batch');
      const sendBatch = vi.spyOn(batch, 'triggerBatch').mockResolvedValue(undefined);
      await expect(batch.dispatchContainerForEvent('update-failed', plain(), {})).resolves.toBe(
        true,
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(sendBatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('optimistic dispatch failure handling', () => {
  test('warns once, then suppresses an identical failure and still queues the outbox entry', async () => {
    const trigger = createTrigger('slack');
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('smtp down'));
    const container = createContainer('c1');

    trigger.dispatchToTriggerOptimistically('update-failed', container);
    await flush();
    expect(trigger.log.warn).toHaveBeenCalledWith('Error handling update-failed event (smtp down)');

    trigger.dispatchToTriggerOptimistically('update-failed', container);
    await flush();
    expect(trigger.log.warn).toHaveBeenCalledTimes(1);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Suppressed repeated error handling update-failed event (smtp down)',
    );
    expect(enqueueOutboxEntry).toHaveBeenCalledTimes(2);
    expect(enqueueOutboxEntry).toHaveBeenCalledWith({
      eventName: 'update-failed',
      payload: { container },
      triggerId: trigger.getId(),
      containerId: 'c1',
    });
  });

  test('an action trigger failure is never queued for replay', async () => {
    const trigger = createTrigger('command');
    vi.spyOn(trigger, 'trigger').mockRejectedValue(new Error('exit 1'));
    trigger.dispatchToTriggerOptimistically('update-failed', createContainer('c1'));
    await flush();
    expect(enqueueOutboxEntry).not.toHaveBeenCalled();
  });
});

describe('outbox replay', () => {
  test('rejects an entry with no payload at all', async () => {
    const trigger = createTrigger('slack');
    await expect(trigger.dispatchOutboxEntry({ id: 'e1' } as any)).rejects.toThrow(
      'Outbox entry e1 missing container payload',
    );
    await expect(trigger.dispatchOutboxEntry({ id: 'e2', payload: null } as any)).rejects.toThrow(
      'Outbox entry e2 missing container payload',
    );
  });
});
