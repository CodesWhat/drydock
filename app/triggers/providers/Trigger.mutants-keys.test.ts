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

const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

describe('recreated alias canonicalization', () => {
  test('only strips the alias when the rest of the name runs to the end of the string', () => {
    const multiline = { container: { name: 'abcdef012345_a\nb' }, changed: false } as any;
    Trigger.canonicalizeReportName(multiline);
    expect(multiline.container.name).toBe('abcdef012345_a\nb');

    const single = { container: { name: 'abcdef012345_a' }, changed: false } as any;
    Trigger.canonicalizeReportName(single);
    expect(single.container.name).toBe('a');
  });
});

describe('auto trigger error suppression retention', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('keeps a seen signature for a full minute but forgets it after that', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const trigger = createTrigger('slack');
    const container = createContainer('c1');
    trigger.shouldSuppressAutoTriggerError('update-available', container, 'first');
    expect(trigger.autoTriggerErrorSeenAt.size).toBe(1);

    vi.setSystemTime(new Date('2026-01-01T00:00:10.000Z'));
    trigger.shouldSuppressAutoTriggerError('update-available', container, 'second');
    expect(trigger.autoTriggerErrorSeenAt.size).toBe(2);

    vi.setSystemTime(new Date('2026-01-01T00:01:01.000Z'));
    trigger.shouldSuppressAutoTriggerError('update-available', container, 'third');
    expect(trigger.autoTriggerErrorSeenAt.size).toBe(2);
    expect(
      [...trigger.autoTriggerErrorSeenAt.keys()].some((k: string) => k.endsWith('|first')),
    ).toBe(false);
  });

  test('builds the signature from the watcher, falling back to unknown without a container', () => {
    const trigger = createTrigger('slack');
    expect(
      trigger.buildAutoTriggerErrorSignature('update-available', { watcher: 'w1' }, 'boom'),
    ).toBe(`${trigger.getId()}|update-available|w1|boom`);
    expect(trigger.buildAutoTriggerErrorSignature('update-available', undefined, 'boom')).toBe(
      `${trigger.getId()}|update-available|unknown|boom`,
    );
    expect(trigger.buildAutoTriggerErrorSignature('update-available', {}, 'boom')).toBe(
      `${trigger.getId()}|update-available|unknown|boom`,
    );
  });
});

describe('container notification keys', () => {
  const keyOf = (container: unknown) =>
    (createTrigger('slack') as any).resolveRecentApplicationKey(container, '');

  test('prefers a non-empty string id', () => {
    expect(keyOf({ id: 'abc', watcher: 'w', name: 'n' })).toBe('abc');
  });

  test('falls back to watcher_name when the id is empty or not a string', () => {
    expect(keyOf({ id: '', watcher: 'w', name: 'n' })).toBe('w_n');
    expect(keyOf({ id: 5, watcher: 'w', name: 'n' })).toBe('w_n');
    expect(keyOf({ watcher: 'w', name: 'n' })).toBe('w_n');
  });

  test('has no key without a usable watcher and name', () => {
    expect(keyOf({ watcher: '', name: 'n' })).toBeUndefined();
    expect(keyOf({ watcher: 7, name: 'n' })).toBeUndefined();
    expect(keyOf({ name: 'n' })).toBeUndefined();
    expect(keyOf({ watcher: 'w', name: '' })).toBeUndefined();
    expect(keyOf({ watcher: 'w', name: 7 })).toBeUndefined();
    expect(keyOf({ watcher: 'w' })).toBeUndefined();
    expect(keyOf({})).toBeUndefined();
  });

  test('has no key for a missing, null or non-object container', () => {
    expect(keyOf(undefined)).toBeUndefined();
    expect(keyOf(null)).toBeUndefined();
    expect(keyOf('some-string')).toBeUndefined();
    const fn = Object.assign(() => undefined, { id: 'fn-id' });
    expect(keyOf(fn)).toBeUndefined();
  });

  test('resolveRecentApplicationKey falls back to a non-empty container name only', () => {
    const trigger = createTrigger('slack') as any;
    expect(trigger.resolveRecentApplicationKey(undefined, 'by-name')).toBe('by-name');
    expect(trigger.resolveRecentApplicationKey(undefined, '')).toBeUndefined();
  });
});

describe('recently-applied name keys', () => {
  const keysAfterApplied = async (container: any | undefined, containerName: string) => {
    const trigger = createTrigger('slack') as any;
    await trigger.handleContainerUpdateAppliedEvent(
      container ? { containerName, container } : containerName,
    );
    return [...trigger.recentlyAppliedContainerKeys.keys()];
  };

  test('files a plain container under its id and watcher_name', async () => {
    expect(await keysAfterApplied({ id: 'i1', name: 'n1', watcher: 'w1' }, 'n1')).toEqual([
      'i1',
      'w1_n1',
    ]);
  });

  test('qualifies the name key with the agent, and ignores an empty agent', async () => {
    expect(
      await keysAfterApplied({ id: 'i1', name: 'n1', watcher: 'w1', agent: 'edge' }, 'n1'),
    ).toEqual(['i1', 'edge::w1_n1']);
    expect(
      await keysAfterApplied({ id: 'i1', name: 'n1', watcher: 'w1', agent: '' }, 'n1'),
    ).toEqual(['i1', 'w1_n1']);
  });

  test('adds no name key without a watcher, or when the container is unknown', async () => {
    expect(await keysAfterApplied({ id: 'i1', name: 'n1', watcher: '' }, 'n1')).toEqual(['i1']);
    expect(await keysAfterApplied(undefined, 'only-a-name')).toEqual(['only-a-name']);
  });

  test('adds no second key when the name key equals the id key', async () => {
    expect(await keysAfterApplied({ id: '', name: 'n1', watcher: 'w1' }, 'n1')).toEqual(['w1_n1']);
  });
});

describe('update-applied payload handling', () => {
  test('ignores a null payload and an empty container name', async () => {
    const trigger = createTrigger('slack') as any;
    await expect(trigger.handleContainerUpdateAppliedEvent(null)).resolves.toBeUndefined();
    await expect(trigger.handleContainerUpdateAppliedEvent('')).resolves.toBeUndefined();
    await expect(
      trigger.handleContainerUpdateAppliedEvent({ containerName: '' }),
    ).resolves.toBeUndefined();
    await expect(
      trigger.handleContainerUpdateAppliedEvent({ containerName: 5 }),
    ).resolves.toBeUndefined();
    expect(trigger.recentlyAppliedContainerKeys.size).toBe(0);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Skipping update-applied event because container name is missing',
    );
  });

  test('handleContainerUpdateApplied tolerates a null payload', async () => {
    const trigger = createTrigger('slack') as any;
    await expect(trigger.handleContainerUpdateApplied(null)).resolves.toBeUndefined();
    await expect(trigger.handleContainerUpdateApplied('')).resolves.toBeUndefined();
  });

  test('only a literal selfUpdate=true marks the dispatched event as a self update', async () => {
    const trigger = createTrigger('slack') as any;
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const container = createContainer('c1');

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: container.name,
      container,
      selfUpdate: true,
    });
    await flush();
    expect(send.mock.calls[0][0].notificationEvent).toEqual({
      kind: 'update-applied',
      selfUpdate: true,
    });

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: container.name,
      container,
      selfUpdate: 'yes',
    });
    await flush();
    expect(send.mock.calls[1][0].notificationEvent).toEqual({ kind: 'update-applied' });

    await trigger.handleContainerUpdateAppliedEvent({ containerName: container.name, container });
    await flush();
    expect(send.mock.calls[2][0].notificationEvent).toEqual({ kind: 'update-applied' });
  });

  test('a string payload never carries a self update flag', async () => {
    const trigger = createTrigger('slack') as any;
    const container = createContainer('c1');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([container]);
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    await trigger.handleContainerUpdateAppliedEvent(container.id);
    await flush();
    expect(send.mock.calls[0][0].notificationEvent).toEqual({ kind: 'update-applied' });
  });

  test('clears history for a container id, and only for a non-empty string id', async () => {
    const trigger = createTrigger('slack') as any;
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'n1',
      container: { id: 'cid-1', name: 'n1', watcher: 'w1' },
    });
    expect(notificationHistoryStore.clearNotificationsForContainerAndEvent).toHaveBeenCalledWith(
      'cid-1',
      'update-available',
    );
    expect(notificationHistoryStore.clearNotificationsForContainerAndEvent).toHaveBeenCalledWith(
      'cid-1',
      'update-available-digest',
    );

    vi.mocked(notificationHistoryStore.clearNotificationsForContainerAndEvent).mockClear();
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'n2',
      container: { id: '', name: 'n2', watcher: 'w1' },
    });
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'n3',
      container: { id: 7, name: 'n3', watcher: 'w1' },
    });
    await trigger.handleContainerUpdateAppliedEvent('unknown-container');
    expect(notificationHistoryStore.clearNotificationsForContainerAndEvent).not.toHaveBeenCalled();
  });
});

describe('digest buffer eviction on update-applied', () => {
  test('evicts by id, then by name for agent-less containers, then by full name scan', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    const evicted = createContainer('buffered-1', { name: 'web', watcher: 'w1' });
    trigger.digestBuffer.set('some-other-key', evicted);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'w1_web',
      container: createContainer('different-id', { name: 'web', watcher: 'w1' }),
    });

    expect(trigger.digestBuffer.has('some-other-key')).toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      expect.stringContaining('from digest buffer (update applied)'),
    );
  });

  test('a name delete is skipped for an agent-held container', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    const bufferedUnderName = createContainer('x', { name: 'web', watcher: 'w1' });
    trigger.digestBuffer.set('w1_web', bufferedUnderName);

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'w1_web',
      container: createContainer('agent-held', { name: 'web', watcher: 'w1', agent: 'edge' }),
    });

    expect(trigger.digestBuffer.has('w1_web')).toBe(true);
  });

  test('a name delete is skipped when the name equals the notification key', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    trigger.digestBuffer.set('plain', createContainer('plain'));
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'plain',
      container: createContainer('plain'),
    });
    expect(trigger.digestBuffer.has('plain')).toBe(false);
    expect(trigger.log.debug).toHaveBeenCalledWith(
      'Evicted plain from digest buffer (update applied)',
    );
  });

  test('the scan only evicts entries of the same agent and reports nothing when nothing matched', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    trigger.digestBuffer.set(
      'remote-entry',
      createContainer('r1', { name: 'web', watcher: 'w1', agent: 'edge' }),
    );
    trigger.digestBuffer.set('local-entry', createContainer('l1', { name: 'web', watcher: 'w1' }));

    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'w1_web',
      container: createContainer('l-new', { name: 'web', watcher: 'w1' }),
    });

    expect(trigger.digestBuffer.has('local-entry')).toBe(false);
    expect(trigger.digestBuffer.has('remote-entry')).toBe(true);

    trigger.log.debug.mockClear();
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'nothing-buffered',
      container: createContainer('zzz', { name: 'nothing-buffered', watcher: 'w9' }),
    });
    expect(trigger.log.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('from digest buffer (update applied)'),
    );
  });

  test('scans every entry, not just the first match', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    trigger.digestBuffer.set('k1', createContainer('a1', { name: 'web', watcher: 'w1' }));
    trigger.digestBuffer.set('k2', createContainer('a2', { name: 'web', watcher: 'w1' }));
    await trigger.handleContainerUpdateAppliedEvent({
      containerName: 'w1_web',
      container: createContainer('new', { name: 'web', watcher: 'w1' }),
    });
    expect(trigger.digestBuffer.size).toBe(0);
  });

  test('without a resolved container the scan still evicts by full name', async () => {
    const trigger = createTrigger('slack', 'digest') as any;
    trigger.digestBuffer.set('k1', createContainer('a1', { name: 'web', watcher: 'w1' }));
    await trigger.handleContainerUpdateAppliedEvent('w1_web');
    expect(trigger.digestBuffer.size).toBe(0);
  });
});
