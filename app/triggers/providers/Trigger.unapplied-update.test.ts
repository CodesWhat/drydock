/**
 * A dry run, and an update that was refused or failed, replaced nothing. Neither
 * may be treated as an applied or delivered update.
 */
import * as event from '../../event/index.js';
import * as storeContainer from '../../store/container.js';
import * as notificationStore from '../../store/notification.js';
import * as notificationHistoryStore from '../../store/notification-history.js';
import * as updateOperationStore from '../../store/update-operation.js';
import { createMigratedMemoryDatabase } from '../../test/sqlite-db.js';
import { resetNotificationSkips } from '../notification-skips.js';
import Trigger from './Trigger.js';

const mockEnqueue = vi.hoisted(() => vi.fn());
const mockDispatchAccepted = vi.hoisted(() => vi.fn());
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
vi.mock('../../updates/request-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../updates/request-update.js')>()),
  enqueueContainerUpdates: mockEnqueue,
  dispatchAccepted: mockDispatchAccepted,
}));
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

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

const applied = (container: any, phase?: 'dryrun') => ({
  containerName: `test_${container.name}`,
  container,
  ...(phase ? { phase } : {}),
});

describe('an update-applied event for a dry run', () => {
  test('a notification trigger sends nothing and keeps what it had', async () => {
    const trigger = createTrigger('slack', 'digest');
    const send = vi.spyOn(trigger, 'trigger').mockResolvedValue(undefined);
    const container = createContainer('1');
    trigger.digestBufferStore.set('1', container);

    await trigger.handleContainerUpdateAppliedEvent(applied(container, 'dryrun'));
    await flush();

    expect(send).not.toHaveBeenCalled();
    expect(trigger.digestBuffer.has('1')).toBe(true);
    expect(notificationHistoryStore.clearNotificationsForContainerAndEvent).not.toHaveBeenCalled();
    expect(trigger.isSuppressedByRecentApplication(container, 'x')).toBe(false);
  });

  test('an update action only holds the candidate back from the next scan', async () => {
    const trigger = createTrigger('docker');
    const container = createContainer('1');

    await trigger.handleContainerUpdateAppliedEvent(applied(container, 'dryrun'));

    expect(notificationHistoryStore.clearNotificationsForContainerAndEvent).not.toHaveBeenCalled();
    expect(trigger.isSuppressedByRecentApplication(container, 'x')).toBe(true);
  });

  test('a command action is not held back', async () => {
    const trigger = createTrigger('command');
    const container = createContainer('1');

    await trigger.handleContainerUpdateAppliedEvent(applied(container, 'dryrun'));

    expect(trigger.isSuppressedByRecentApplication(container, 'x')).toBe(false);
  });

  test('the pending notification is not dismissed', async () => {
    const trigger = createTrigger('slack');
    const dismiss = vi.spyOn(trigger, 'dismiss').mockResolvedValue(undefined);
    const container = createContainer('1');
    trigger.notificationResults.set('1', { id: 'sent' });

    await trigger.handleContainerUpdateApplied(applied(container, 'dryrun'));
    expect(dismiss).not.toHaveBeenCalled();

    await trigger.handleContainerUpdateApplied(applied(container));
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['slack', 'dryrun', false],
    ['slack', 'staged', false],
    ['slack', 'succeeded', true],
    ['docker', 'dryrun', true],
    ['docker', 'staged', true],
  ])('a restarted %s trigger reads a %s operation as recently applied: %s', (type, phase, held) => {
    const trigger = createTrigger(type);
    const container = createContainer('1');
    vi.mocked(updateOperationStore.listRecentSucceededOperations).mockReturnValue([
      { status: 'succeeded', phase, container, containerName: container.name },
    ] as any);

    trigger.seedRecentApplicationSuppressionFromStore();

    expect(trigger.isSuppressedByRecentApplication(container, 'x')).toBe(held);
  });
});

describe('a digest update action whose update did not happen', () => {
  let db;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    updateOperationStore.createCollections(db);
  });

  afterEach(() => {
    db.close();
  });

  async function flushOnce(trigger: any, container: any) {
    await trigger.handleContainerReportDigest(report(container));
    await trigger.flushDigestBuffer();
  }

  const recordOperation = (
    container: any,
    id: string,
    patch: { status: 'succeeded' | 'failed'; phase: any },
  ) => {
    updateOperationStore.insertOperation({
      id,
      containerId: container.id,
      containerName: container.name,
      container,
      toVersion: container.updateKind.remoteValue,
      status: 'queued',
      phase: 'queued',
    });
    updateOperationStore.markOperationTerminal(id, patch);
  };

  /** Every admitted dispatch ends the way `patch` says. */
  const dispatchEndingAs = (patch: { status: 'succeeded' | 'failed'; phase: any }) => {
    let count = 0;
    mockEnqueue.mockImplementation(async ([container]) => {
      count += 1;
      return { accepted: [{ container, operationId: `op-${count}` }], rejected: [] };
    });
    mockDispatchAccepted.mockImplementation(([{ container, operationId }]) => {
      recordOperation(container, operationId, patch);
    });
  };

  const digestAction = () => {
    const trigger = createTrigger('docker', 'digest');
    const container = createContainer('1');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([container]);
    return { trigger, container };
  };

  test('buffers the candidate again after it was refused at admission', async () => {
    const { trigger, container } = digestAction();
    mockEnqueue.mockResolvedValue({
      accepted: [],
      rejected: [{ message: 'already queued', container }],
    });

    await flushOnce(trigger, container);
    expect(trigger.digestBuffer.size).toBe(0);
    await flushOnce(trigger, container);

    expect(mockEnqueue).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['failed', { status: 'failed', phase: 'failed' }],
    ['was only previewed', { status: 'succeeded', phase: 'dryrun' }],
  ] as const)('buffers the candidate again after it %s', async (_label, patch) => {
    const { trigger, container } = digestAction();
    dispatchEndingAs(patch);

    await flushOnce(trigger, container);
    expect(updateOperationStore.getOperationById('op-1')).toMatchObject(patch);
    await flushOnce(trigger, container);

    expect(mockEnqueue).toHaveBeenCalledTimes(2);
  });

  test('does not stage the same candidate twice', async () => {
    const { trigger, container } = digestAction();
    dispatchEndingAs({ status: 'succeeded', phase: 'staged' });

    await flushOnce(trigger, container);
    await flushOnce(trigger, container);

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(trigger.digestBuffer.size).toBe(0);
  });

  test('stages a newer candidate', async () => {
    const { trigger, container } = digestAction();
    dispatchEndingAs({ status: 'succeeded', phase: 'staged' });
    await flushOnce(trigger, container);

    const newer = createContainer('1', {
      result: { tag: '3.0' },
      updateKind: { kind: 'tag', localValue: '1.0', remoteValue: '3.0', semverDiff: 'major' },
    });
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([newer]);
    await flushOnce(trigger, newer);

    expect(mockEnqueue).toHaveBeenCalledTimes(2);
  });

  test('retries a candidate whose latest attempt failed after it was staged', async () => {
    const { trigger, container } = digestAction();
    dispatchEndingAs({ status: 'succeeded', phase: 'staged' });
    await flushOnce(trigger, container);

    vi.useFakeTimers({ now: Date.now() + 1000 });
    recordOperation(container, 'op-manual', { status: 'failed', phase: 'failed' });
    vi.useRealTimers();
    await flushOnce(trigger, container);

    expect(mockEnqueue).toHaveBeenCalledTimes(2);
  });

  test('a dry run since buffering holds the candidate until the hold expires', async () => {
    const { trigger, container } = digestAction();
    dispatchEndingAs({ status: 'succeeded', phase: 'dryrun' });
    await trigger.handleContainerReportDigest(report(container));
    await trigger.handleContainerUpdateAppliedEvent(applied(container, 'dryrun'));

    await trigger.flushDigestBuffer();
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(trigger.digestBuffer.size).toBe(1);

    vi.useFakeTimers({ now: Date.now() + 2 * 60 * 60 * 1000 });
    await trigger.flushDigestBuffer();
    vi.useRealTimers();

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(trigger.digestBuffer.size).toBe(0);
  });

  test('a notification trigger still sends a candidate once', async () => {
    const trigger = createTrigger('slack', 'digest');
    const send = vi.spyOn(trigger, 'triggerBatch').mockResolvedValue(undefined);
    const container = createContainer('1');
    vi.mocked(storeContainer.getContainersRaw).mockReturnValue([container]);

    await flushOnce(trigger, container);
    await flushOnce(trigger, container);

    expect(send).toHaveBeenCalledTimes(1);
  });
});
