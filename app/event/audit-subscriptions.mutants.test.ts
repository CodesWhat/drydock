/**
 * Mutation-testing pins for the audit subscriptions: handler registration options, the audit
 * entry each event produces, dedupe windows and pruning, the lifecycle signature that decides
 * whether a container update is worth an audit row, and the optional metrics counter.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ContainerReport } from '../model/container.js';
import type { AuditSubscriptionRegistrars } from './audit-subscriptions.js';
import {
  clearAuditSubscriptionCachesForTests,
  pruneAuditDedupeCacheForTests,
  registerAuditLogSubscriptions,
} from './audit-subscriptions.js';
import type {
  AgentDisconnectedEventPayload,
  ContainerHealthTransitionEventPayload,
  ContainerLifecycleEventPayload,
  ContainerStateAlertEventPayload,
  ContainerUpdateAppliedEvent,
  GpuThresholdEventPayload,
  MaturityGateClearedEventPayload,
  SecurityAlertEventPayload,
} from './index.js';

const { mockInsertAudit, mockInc, mockGetAuditCounter } = vi.hoisted(() => ({
  mockInsertAudit: vi.fn(),
  mockInc: vi.fn(),
  mockGetAuditCounter: vi.fn(),
}));

vi.mock('../store/audit.js', () => ({ insertAudit: mockInsertAudit }));
vi.mock('../prometheus/audit.js', () => ({ getAuditCounter: mockGetAuditCounter }));

const START = new Date('2026-01-01T00:00:00.000Z');
const START_ISO = START.toISOString();
const SECOND_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIFECYCLE_TTL_MS = 30 * DAY_MS;

type AsyncHandler<T> = (payload: T) => void | Promise<void>;

const orderedRegistrars = [
  'registerContainerReport',
  'registerContainerUpdateApplied',
  'registerContainerUpdateFailed',
  'registerSecurityAlert',
  'registerContainerHealthTransition',
  'registerMaturityGateCleared',
  'registerContainerStateAlert',
  'registerAgentDisconnected',
  'registerGpuThreshold',
  'registerContainerResourceThreshold',
] as const;

function setup() {
  const optionsSeen: Record<string, unknown> = {};
  const handlers: Record<string, AsyncHandler<any>> = {};
  const registrars: Record<string, unknown> = {};
  for (const name of orderedRegistrars) {
    registrars[name] = (handler: AsyncHandler<any>, options?: unknown) => {
      handlers[name] = handler;
      optionsSeen[name] = options;
      return () => {};
    };
  }
  for (const name of [
    'registerContainerAdded',
    'registerContainerUpdated',
    'registerContainerRemoved',
  ]) {
    registrars[name] = (handler: AsyncHandler<any>) => {
      handlers[name] = handler;
    };
  }
  registerAuditLogSubscriptions(registrars as unknown as AuditSubscriptionRegistrars);
  return {
    optionsSeen,
    report: handlers.registerContainerReport as AsyncHandler<ContainerReport>,
    applied: handlers.registerContainerUpdateApplied as AsyncHandler<ContainerUpdateAppliedEvent>,
    failed: handlers.registerContainerUpdateFailed as AsyncHandler<{
      containerName: string;
      error: string;
    }>,
    security: handlers.registerSecurityAlert as AsyncHandler<SecurityAlertEventPayload>,
    health:
      handlers.registerContainerHealthTransition as AsyncHandler<ContainerHealthTransitionEventPayload>,
    maturity: handlers.registerMaturityGateCleared as AsyncHandler<MaturityGateClearedEventPayload>,
    stateAlert:
      handlers.registerContainerStateAlert as AsyncHandler<ContainerStateAlertEventPayload>,
    agent: handlers.registerAgentDisconnected as AsyncHandler<AgentDisconnectedEventPayload>,
    gpu: handlers.registerGpuThreshold as AsyncHandler<GpuThresholdEventPayload>,
    added: handlers.registerContainerAdded as (p: ContainerLifecycleEventPayload) => void,
    updated: handlers.registerContainerUpdated as (p: ContainerLifecycleEventPayload) => void,
    removed: handlers.registerContainerRemoved as (p: ContainerLifecycleEventPayload) => void,
  };
}

function lifecycle(overrides: Record<string, unknown> = {}): ContainerLifecycleEventPayload {
  return {
    id: 'container-1',
    name: 'web',
    watcher: 'docker',
    status: 'running',
    image: { name: 'library/nginx' },
    ...overrides,
  } as unknown as ContainerLifecycleEventPayload;
}

function lastEntry(): Record<string, unknown> {
  return mockInsertAudit.mock.calls.at(-1)![0];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(START);
  clearAuditSubscriptionCachesForTests();
  mockGetAuditCounter.mockReturnValue({ inc: mockInc });
});

afterEach(() => {
  vi.useRealTimers();
  clearAuditSubscriptionCachesForTests();
});

describe('registration', () => {
  test('every ordered audit handler registers under the audit id at order 200', () => {
    const { optionsSeen } = setup();
    for (const name of orderedRegistrars) {
      expect(optionsSeen[name], name).toStrictEqual({ id: 'audit', order: 200 });
    }
  });
});

describe('audit entry shape', () => {
  test('update-available records the full entry with an empty id', async () => {
    const { report } = setup();
    await report({
      container: {
        name: 'api',
        watcher: 'docker',
        image: { name: 'acme/api' },
        updateAvailable: true,
        updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '2.0.0', semverDiff: 'major' },
      },
      changed: true,
    } as unknown as ContainerReport);

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'update-available',
      containerName: 'api',
      containerIdentityKey: '::docker::api',
      containerImage: 'acme/api',
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      updateKind: 'tag',
      semverDiff: 'major',
      status: 'info',
    });
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-available' });
  });

  test('update-available omits containerIdentityKey when the container has no watcher', async () => {
    const { report } = setup();
    await report({
      container: { name: 'api', updateAvailable: true },
      changed: true,
    } as unknown as ContainerReport);

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
  });

  test('update-available ignores an unnamed container even when an update is flagged', async () => {
    const { report } = setup();
    await report({
      container: { watcher: 'docker', updateAvailable: true },
      changed: true,
    } as unknown as ContainerReport);

    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(mockInc).not.toHaveBeenCalled();
  });

  test('update-available re-records when only the local version changes', async () => {
    const { report } = setup();
    const make = (localValue: string) =>
      ({
        container: {
          name: 'api',
          watcher: 'docker',
          updateAvailable: true,
          updateKind: { kind: 'tag', localValue, remoteValue: '2.0.0' },
        },
        changed: true,
      }) as unknown as ContainerReport;

    await report(make('1.0.0'));
    await report(make('1.0.0'));
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    await report(make('1.5.0'));
    expect(mockInsertAudit).toHaveBeenCalledTimes(2);
  });

  test.each([
    [
      'kind',
      { localValue: '1', remoteValue: '2' },
      { kind: '', localValue: '1', remoteValue: '2' },
    ],
    [
      'local value',
      { kind: 'tag', remoteValue: '2' },
      { kind: 'tag', localValue: '', remoteValue: '2' },
    ],
    [
      'remote value',
      { kind: 'tag', localValue: '1' },
      { kind: 'tag', localValue: '1', remoteValue: '' },
    ],
  ])(
    'update-available treats a missing %s the same as an empty one',
    async (_label, missing, empty) => {
      const { report } = setup();
      const make = (updateKind: Record<string, unknown>) =>
        ({
          container: { name: 'api', watcher: 'docker', updateAvailable: true, updateKind },
          changed: true,
        }) as unknown as ContainerReport;

      await report(make(missing));
      await report(make(empty));
      expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    },
  );

  test.each([
    ['a plain string name', 'web', 'update-applied', 'success'],
    ['an object payload', { containerName: 'web' }, 'update-applied', 'success'],
    [
      'a dry run payload',
      { containerName: 'web', phase: 'dryrun' },
      'update-applied-dryrun',
      'info',
    ],
  ])('update applied: %s', async (_label, payload, action, status) => {
    const { applied } = setup();
    await applied(payload as unknown as ContainerUpdateAppliedEvent);

    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action,
      containerName: 'web',
      status,
    });
    expect(mockInc).toHaveBeenCalledWith({ action });
  });

  test.each([
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['an empty containerName', { containerName: '' }],
    ['a non-string containerName', { containerName: 42 }],
    ['a missing containerName', { phase: 'dryrun' }],
  ])('update applied ignores %s', async (_label, payload) => {
    const { applied } = setup();
    await applied(payload as unknown as ContainerUpdateAppliedEvent);

    expect(mockInsertAudit).not.toHaveBeenCalled();
    expect(mockInc).not.toHaveBeenCalled();
  });

  test('update failed records the error as details', async () => {
    const { failed } = setup();
    await failed({ containerName: 'web', error: 'pull failed' });

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'update-failed',
      containerName: 'web',
      status: 'error',
      details: 'pull failed',
    });
    expect(mockInc).toHaveBeenCalledWith({ action: 'update-failed' });
  });

  test('security alert appends the blocking count to the details', async () => {
    const { security } = setup();
    await security({ containerName: 'web', details: 'CVE found', blockingCount: 3 });

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'security-alert',
      containerName: 'web',
      status: 'error',
      details: 'CVE found; blocking=3',
    });
    expect(mockInc).toHaveBeenCalledWith({ action: 'security-alert' });
  });

  test('container unhealthy records the previous health and the identity key', async () => {
    const { health } = setup();
    await health({
      containerName: 'web',
      container: { name: 'web', watcher: 'docker' },
      previousHealth: 'healthy',
    } as unknown as ContainerHealthTransitionEventPayload);

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-unhealthy',
      containerName: 'web',
      containerIdentityKey: '::docker::web',
      status: 'error',
      details: '(was healthy)',
    });
  });

  test('container unhealthy omits the identity key when there is no container', async () => {
    const { health } = setup();
    await health({ containerName: 'web' } as unknown as ContainerHealthTransitionEventPayload);

    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
    expect(lastEntry().details).toBeUndefined();
  });

  test('maturity cleared records the image, identity and the age it cleared after', async () => {
    const { maturity } = setup();
    await maturity({
      container: { name: 'web', watcher: 'docker', image: { name: 'library/nginx' } },
      clearedAt: '2026-01-01T00:00:00.000Z',
      minAgeDays: 7,
    } as unknown as MaturityGateClearedEventPayload);

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'maturity-cleared',
      containerName: 'web',
      containerIdentityKey: '::docker::web',
      containerImage: 'library/nginx',
      status: 'info',
      details: 'maturity gate cleared after 7d',
    });
  });

  test('maturity cleared without an identity omits the key and the details', async () => {
    const { maturity } = setup();
    await maturity({
      container: { name: 'web' },
      clearedAt: '2026-01-01T00:00:00.000Z',
    } as unknown as MaturityGateClearedEventPayload);

    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
    expect(lastEntry().details).toBeUndefined();
  });

  test('agent disconnect records the agent name and reason', async () => {
    const { agent } = setup();
    await agent({ agentName: 'edge-a', reason: 'timeout' } as AgentDisconnectedEventPayload);

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'agent-disconnect',
      containerName: 'edge-a',
      status: 'error',
      details: 'timeout',
    });
  });

  test('container added records the identity and image', () => {
    const { added } = setup();
    added(lifecycle({ agent: 'edge-a' }));

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-added',
      containerName: 'web',
      containerIdentityKey: 'edge-a::docker::web',
      containerImage: 'library/nginx',
      status: 'info',
    });
  });

  test('container added without an identity records no key and no extra fields', () => {
    const { added } = setup();
    added({ id: 'abc' } as unknown as ContainerLifecycleEventPayload);

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-added',
      containerName: 'abc',
      containerImage: undefined,
      status: 'info',
    });
    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
  });

  test('container updated records the status detail and identity', () => {
    const { updated } = setup();
    updated(lifecycle());

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-update',
      containerName: 'web',
      containerIdentityKey: '::docker::web',
      containerImage: 'library/nginx',
      status: 'info',
      details: 'status: running',
    });
  });

  test('container updated without an identity is always recorded with no key', () => {
    const { updated } = setup();
    const payload = { id: 'abc', status: 'running' } as unknown as ContainerLifecycleEventPayload;
    updated(payload);
    updated(payload);

    expect(mockInsertAudit).toHaveBeenCalledTimes(2);
    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
    expect(lastEntry().containerName).toBe('abc');
  });

  test('container removed records the identity and image', () => {
    const { removed } = setup();
    removed(lifecycle({ agent: 'edge-a' }));

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-removed',
      containerName: 'web',
      containerIdentityKey: 'edge-a::docker::web',
      containerImage: 'library/nginx',
      status: 'info',
    });
  });

  test('container removed without an identity records no key', () => {
    const { removed } = setup();
    removed({ id: 'abc' } as unknown as ContainerLifecycleEventPayload);

    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
    expect(lastEntry().containerName).toBe('abc');
  });

  test('an explicit identity key is used verbatim and an empty one falls back to the derived key', () => {
    const { added } = setup();
    added(lifecycle({ identityKey: 'compose::proj::svc' }));
    expect(lastEntry().containerIdentityKey).toBe('compose::proj::svc');

    added(lifecycle({ identityKey: '' }));
    expect(lastEntry().containerIdentityKey).toBe('::docker::web');
  });

  test('container removed forgets update-available state so the next report records again', async () => {
    const { report, removed } = setup();
    const container = {
      name: 'api',
      watcher: 'docker',
      updateAvailable: true,
      updateKind: { kind: 'tag', localValue: '1', remoteValue: '2' },
    };
    await report({ container, changed: true } as unknown as ContainerReport);
    await report({ container, changed: true } as unknown as ContainerReport);
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);

    removed(container as unknown as ContainerLifecycleEventPayload);
    await report({ container, changed: true } as unknown as ContainerReport);
    expect(
      mockInsertAudit.mock.calls.filter(([e]) => e.action === 'update-available'),
    ).toHaveLength(2);
  });
});

describe('container state alert details', () => {
  const alert = (overrides: Record<string, unknown>) =>
    ({
      kind: 'container-restart-loop',
      containerName: 'web',
      reason: 'restarting',
      ...overrides,
    }) as unknown as ContainerStateAlertEventPayload;

  test.each([
    [
      'restart loop with count and window',
      { restartCount: 3, windowSeconds: 300 },
      '3 crashes in 300s',
    ],
    [
      'restart loop with a zero count',
      { restartCount: 0, windowSeconds: 300 },
      '0 crashes in 300s',
    ],
    ['restart loop with only a count', { restartCount: 3 }, 'restarting'],
    ['restart loop with only a window', { windowSeconds: 300 }, 'restarting'],
    ['restart loop with neither', {}, 'restarting'],
    [
      'another kind with count and window',
      { kind: 'container-exited', restartCount: 3, windowSeconds: 300 },
      'restarting',
    ],
  ])('%s', async (_label, overrides, details) => {
    const { stateAlert } = setup();
    await stateAlert(alert(overrides));
    expect(lastEntry().details).toBe(details);
  });

  test('records the kind as the action, the image and the identity', async () => {
    const { stateAlert } = setup();
    await stateAlert(
      alert({
        kind: 'container-oom-killed',
        container: { name: 'web', watcher: 'docker', image: { name: 'library/nginx' } },
      }),
    );

    expect(lastEntry()).toStrictEqual({
      id: '',
      timestamp: START_ISO,
      action: 'container-oom-killed',
      containerName: 'web',
      containerIdentityKey: '::docker::web',
      containerImage: 'library/nginx',
      status: 'error',
      details: 'restarting',
    });
    expect(mockInc).toHaveBeenCalledWith({ action: 'container-oom-killed' });
  });

  test('a container without an image records no image field', async () => {
    const { stateAlert } = setup();
    await stateAlert(
      alert({ kind: 'container-exited', container: { name: 'web', watcher: 'docker' } }),
    );

    expect(lastEntry().containerIdentityKey).toBe('::docker::web');
    expect(Object.hasOwn(lastEntry(), 'containerImage')).toBe(false);
  });

  test('a stopped container is info and one without a container carries no image or key', async () => {
    const { stateAlert } = setup();
    await stateAlert(alert({ kind: 'container-stopped' }));

    expect(lastEntry().status).toBe('info');
    expect(Object.hasOwn(lastEntry(), 'containerIdentityKey')).toBe(false);
    expect(Object.hasOwn(lastEntry(), 'containerImage')).toBe(false);
  });
});

describe('dedupe windows', () => {
  test('security alerts dedupe per container and details', async () => {
    const { security } = setup();
    await security({ containerName: 'web', details: 'one' });
    await security({ containerName: 'web', details: 'one' });
    await security({ containerName: 'web', details: 'two' });
    await security({ containerName: 'api', details: 'one' });
    expect(mockInsertAudit).toHaveBeenCalledTimes(3);
  });

  test('agent disconnects dedupe per agent and reason, for exactly 60 seconds', async () => {
    const { agent } = setup();
    await agent({ agentName: 'edge-a', reason: 'timeout' } as AgentDisconnectedEventPayload);
    await agent({ agentName: 'edge-b', reason: 'timeout' } as AgentDisconnectedEventPayload);
    await agent({ agentName: 'edge-a', reason: 'closed' } as AgentDisconnectedEventPayload);
    expect(mockInsertAudit).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(59 * SECOND_MS);
    await agent({ agentName: 'edge-a', reason: 'timeout' } as AgentDisconnectedEventPayload);
    expect(mockInsertAudit).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(SECOND_MS);
    await agent({ agentName: 'edge-a', reason: 'timeout' } as AgentDisconnectedEventPayload);
    expect(mockInsertAudit).toHaveBeenCalledTimes(4);
  });

  test('agent disconnects without a reason still dedupe by agent', async () => {
    const { agent } = setup();
    await agent({ agentName: 'edge-a' } as AgentDisconnectedEventPayload);
    await agent({ agentName: 'edge-a' } as AgentDisconnectedEventPayload);
    await agent({ agentName: 'edge-a', reason: '' } as AgentDisconnectedEventPayload);
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
  });

  test('container state alerts dedupe per kind and container, for exactly 60 seconds', async () => {
    const { stateAlert } = setup();
    const stopped = {
      kind: 'container-stopped',
      containerName: 'web',
    } as ContainerStateAlertEventPayload;
    await stateAlert(stopped);
    await stateAlert({ ...stopped, kind: 'container-exited' });
    await stateAlert({ ...stopped, containerName: 'api' });
    expect(mockInsertAudit).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(59 * SECOND_MS);
    await stateAlert(stopped);
    expect(mockInsertAudit).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(SECOND_MS);
    await stateAlert(stopped);
    expect(mockInsertAudit).toHaveBeenCalledTimes(4);
  });

  test('unhealthy and maturity-cleared events dedupe for five minutes', async () => {
    const { health, maturity } = setup();
    const unhealthy = { containerName: 'web' } as ContainerHealthTransitionEventPayload;
    const cleared = {
      container: { name: 'web' },
      clearedAt: 'a',
    } as unknown as MaturityGateClearedEventPayload;

    await health(unhealthy);
    await maturity(cleared);
    vi.advanceTimersByTime(5 * 60 * SECOND_MS - 1);
    await health(unhealthy);
    await maturity(cleared);
    expect(mockInsertAudit).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);
    await health(unhealthy);
    await maturity(cleared);
    expect(mockInsertAudit).toHaveBeenCalledTimes(4);
  });

  test('security alerts are deduped until their five minute window passes', async () => {
    const { security } = setup();
    await security({ containerName: 'web', details: 'one' });
    vi.advanceTimersByTime(5 * 60 * SECOND_MS - 1);
    await security({ containerName: 'web', details: 'one' });
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await security({ containerName: 'web', details: 'one' });
    expect(mockInsertAudit).toHaveBeenCalledTimes(2);
  });

  describe('pruneAuditDedupeCache', () => {
    const WINDOW = 1000;

    test('keeps entries up to twice the window old, boundary included, and drops older ones', () => {
      const now = 10_000;
      const cache = new Map<string, number>([
        ['fresh', now - 1],
        ['one-and-a-half', now - 1.5 * WINDOW],
        ['boundary', now - 2 * WINDOW],
        ['stale', now - 2 * WINDOW - 1],
      ]);

      pruneAuditDedupeCacheForTests(cache, now, WINDOW);

      expect([...cache.keys()]).toStrictEqual(['fresh', 'one-and-a-half', 'boundary']);
    });
  });
});

describe('lifecycle audit state retention', () => {
  test('a container is remembered for 30 days, boundary included', () => {
    const { added, updated } = setup();
    added(lifecycle());
    mockInsertAudit.mockClear();

    vi.setSystemTime(START.getTime() + LIFECYCLE_TTL_MS);
    added(lifecycle({ name: 'other' }));
    mockInsertAudit.mockClear();

    updated(lifecycle());
    expect(mockInsertAudit).not.toHaveBeenCalled();
  });

  test('a container is forgotten once it is older than 30 days', () => {
    const { added, updated } = setup();
    added(lifecycle());
    mockInsertAudit.mockClear();

    vi.setSystemTime(START.getTime() + LIFECYCLE_TTL_MS + 1);
    added(lifecycle({ name: 'other' }));
    mockInsertAudit.mockClear();

    updated(lifecycle());
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
  });

  test('a container is still remembered well inside the window', () => {
    const { added, updated } = setup();
    added(lifecycle());

    vi.setSystemTime(START.getTime() + 29 * DAY_MS);
    added(lifecycle({ name: 'other' }));
    mockInsertAudit.mockClear();

    updated(lifecycle());
    expect(mockInsertAudit).not.toHaveBeenCalled();
  });
});

describe('lifecycle signature', () => {
  function expectUpdateRecorded(
    base: Record<string, unknown>,
    changed: Record<string, unknown>,
  ): void {
    const { added, updated } = setup();
    added(lifecycle(base));
    mockInsertAudit.mockClear();

    updated(lifecycle(base));
    expect(mockInsertAudit).not.toHaveBeenCalled();

    updated(lifecycle(changed));
    expect(mockInsertAudit).toHaveBeenCalledTimes(1);
    expect(lastEntry().action).toBe('container-update');
  }

  const policy = (overrides: Record<string, unknown>) => ({ updatePolicy: overrides });

  test.each([
    ['error message', { error: { message: 'boom' } }, { error: { message: 'bang' } }],
    ['image name', {}, { image: { name: 'library/redis' } }],
    [
      'image tag',
      { image: { name: 'n', tag: { value: '1' } } },
      { image: { name: 'n', tag: { value: '2' } } },
    ],
    [
      'image digest',
      { image: { name: 'n', digest: { value: 'sha256:a' } } },
      { image: { name: 'n', digest: { value: 'sha256:b' } } },
    ],
    ['result tag', { result: { tag: '1' } }, { result: { tag: '2' } }],
    ['result digest', { result: { digest: 'sha256:a' } }, { result: { digest: 'sha256:b' } }],
    ['update kind', { updateKind: { kind: 'tag' } }, { updateKind: { kind: 'digest' } }],
    [
      'update kind local value',
      { updateKind: { localValue: '1' } },
      { updateKind: { localValue: '2' } },
    ],
    [
      'update kind remote value',
      { updateKind: { remoteValue: '1' } },
      { updateKind: { remoteValue: '2' } },
    ],
    [
      'update kind semver diff',
      { updateKind: { semverDiff: 'minor' } },
      { updateKind: { semverDiff: 'major' } },
    ],
    ['update available', {}, { updateAvailable: true }],
    [
      'update available from an explicit null',
      { updateAvailable: null },
      { updateAvailable: true },
    ],
    [
      'effective maturity mode',
      policy({ maturityMode: 'all' }),
      policy({ maturityMode: 'mature' }),
    ],
    [
      'effective maturity min age',
      policy({ maturityMinAgeDays: 7 }),
      policy({ maturityMinAgeDays: 14 }),
    ],
    ['effective skip tags', policy({ skipTags: ['a'] }), policy({ skipTags: ['b'] })],
    ['effective skip digests', policy({ skipDigests: ['a'] }), policy({ skipDigests: ['b'] })],
    [
      'effective snooze',
      policy({ snoozeUntil: '2026-02-01T00:00:00.000Z' }),
      policy({ snoozeUntil: '2026-03-01T00:00:00.000Z' }),
    ],
    [
      'declarative env policy',
      { updatePolicyDeclarative: { env: { maturityMode: 'all' } } },
      { updatePolicyDeclarative: { env: { maturityMode: 'mature' } } },
    ],
    [
      'declarative label policy',
      { updatePolicyDeclarative: { label: { maturityMode: 'all' } } },
      { updatePolicyDeclarative: { label: { maturityMode: 'mature' } } },
    ],
    [
      'override policy',
      { updatePolicyOverrides: { maturityMinAgeDays: 7 } },
      { updatePolicyOverrides: { maturityMinAgeDays: 14 } },
    ],
    [
      'skip tags source',
      { updatePolicySources: { skipTags: 'env' } },
      { updatePolicySources: { skipTags: 'label' } },
    ],
    [
      'skip digests source',
      { updatePolicySources: { skipDigests: 'env' } },
      { updatePolicySources: { skipDigests: 'label' } },
    ],
    [
      'maturity mode source',
      { updatePolicySources: { maturityMode: 'env' } },
      { updatePolicySources: { maturityMode: 'label' } },
    ],
    [
      'maturity min age source',
      { updatePolicySources: { maturityMinAgeDays: 'env' } },
      { updatePolicySources: { maturityMinAgeDays: 'label' } },
    ],
  ])('a change to the %s is recorded', (_label, base, changed) => {
    expectUpdateRecorded(base, changed);
  });

  test.each([
    ['effective', 'updatePolicy'],
    ['declarative', 'updatePolicyDeclarative'],
    ['override', 'updatePolicyOverrides'],
  ])('a %s policy key that appears as undefined is a change', (_label, key) => {
    expectUpdateRecorded({}, { [key]: undefined });
  });

  test('skip tag and digest order does not count as a change', () => {
    const { added, updated } = setup();
    added(lifecycle({ updatePolicy: { skipTags: ['b', 'a'], skipDigests: ['y', 'x'] } }));
    mockInsertAudit.mockClear();

    updated(lifecycle({ updatePolicy: { skipTags: ['a', 'b'], skipDigests: ['x', 'y'] } }));
    expect(mockInsertAudit).not.toHaveBeenCalled();
  });
});

describe('missing metrics counter', () => {
  test('every handler still records its audit entry when the counter is not registered', async () => {
    mockGetAuditCounter.mockReturnValue(undefined);
    const h = setup();

    await h.report({
      container: { name: 'api', watcher: 'docker', updateAvailable: true },
      changed: true,
    } as unknown as ContainerReport);
    await h.applied('web');
    await h.failed({ containerName: 'web', error: 'x' });
    await h.security({ containerName: 'web', details: 'x' });
    await h.health({ containerName: 'web' } as ContainerHealthTransitionEventPayload);
    await h.maturity({
      container: { name: 'web' },
      clearedAt: 'a',
    } as unknown as MaturityGateClearedEventPayload);
    await h.stateAlert({ kind: 'container-stopped', containerName: 'web' });
    await h.agent({ agentName: 'edge-a' } as AgentDisconnectedEventPayload);
    h.added(lifecycle());
    h.updated(lifecycle({ name: 'other' }));
    h.removed(lifecycle());

    expect(mockInsertAudit).toHaveBeenCalledTimes(11);
    expect(mockInc).not.toHaveBeenCalled();
  });
});
