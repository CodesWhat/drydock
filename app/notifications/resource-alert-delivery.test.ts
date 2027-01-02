import type { ContainerResourceThresholdEventPayload } from '../event/index.js';
import type { Container } from '../model/container.js';
import * as notificationStore from '../store/notification.js';
import * as outboxStore from '../store/notification-outbox.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import Trigger, { getNotificationEvent } from '../triggers/providers/Trigger.js';
import { OutboxWorker } from './outbox-worker.js';

const start = Date.parse('2026-03-14T12:00:00Z');
const container = { id: 'c1', name: 'web', watcher: 'local', status: 'running' } as Container;
const ruleId = 'container-resource-threshold';

function createDestination(name: string, type = 'ntfy') {
  const trigger = new Trigger();
  trigger.kind = 'trigger';
  trigger.type = type;
  trigger.name = name;
  trigger.configuration = { mode: 'batch' };
  return trigger;
}

const payload: ContainerResourceThresholdEventPayload = {
  container,
  containerName: container.name,
  timestamp: new Date(start).toISOString(),
  metric: 'cpu',
  state: 'firing',
  limit: 85,
  value: 90,
  forSeconds: 0,
};

function createWorker(...destinations: Trigger[]) {
  const byId = new Map(destinations.map((trigger) => [trigger.getId(), trigger]));
  return new OutboxWorker({
    deliver: async (entry) => {
      const destination = byId.get(entry.triggerId);
      if (!destination) throw new Error(`Unexpected destination ${entry.triggerId}`);
      await destination.dispatchOutboxEntry(entry);
    },
    randomFn: () => 0,
  });
}

function recordDelivery(delivered: string[]) {
  return async (snapshot: Container) => {
    const alert = getNotificationEvent(snapshot);
    if (alert?.kind !== ruleId) throw new Error('Expected a resource alert');
    delivered.push(
      `${snapshot.agent ?? 'controller'}/${snapshot.watcher}/${snapshot.id}/${alert.metric}/${alert.state}`,
    );
  };
}

describe('resource alert outbox delivery', () => {
  let db: ReturnType<typeof createMigratedMemoryDatabase>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    db = createMigratedMemoryDatabase();
    notificationStore.createCollections(db);
    outboxStore.createCollections(db);
    notificationStore.updateNotificationRule(ruleId, { enabled: true });
  });

  afterEach(() => {
    outboxStore._resetOutboxStoreForTests();
    db.close();
    vi.useRealTimers();
  });

  test('delivers every transition in order after a provider outage', async () => {
    const destination = createDestination('primary');
    const worker = createWorker(destination);
    const delivered: string[] = [];
    const provider = vi
      .spyOn(destination, 'trigger')
      .mockRejectedValueOnce(new Error('provider offline'))
      .mockImplementation(recordDelivery(delivered));

    await destination.handleContainerResourceThreshold(payload);
    expect(provider).not.toHaveBeenCalled();
    await worker.drain();

    vi.setSystemTime(start + 10_000);
    await destination.handleContainerResourceThreshold({ ...payload, state: 'recovered' });
    await worker.drain();
    expect(provider).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 30_000);
    await worker.drain();
    expect(delivered).toEqual(['controller/local/c1/cpu/firing']);
    await worker.drain();
    expect(delivered).toEqual([
      'controller/local/c1/cpu/firing',
      'controller/local/c1/cpu/recovered',
    ]);
  });

  test('holds a recovery through an in-flight failure but delivers unrelated alerts', async () => {
    const primary = createDestination('primary');
    const secondary = createDestination('secondary');
    const worker = createWorker(primary, secondary);
    const sent: string[] = [];
    const settled = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(primary, 'trigger')
      .mockImplementationOnce(async () => {
        started.resolve();
        await settled.promise;
      })
      .mockImplementation(recordDelivery(sent));
    const sentToSecondary: string[] = [];
    vi.spyOn(secondary, 'trigger').mockImplementation(recordDelivery(sentToSecondary));

    await primary.handleContainerResourceThreshold(payload);
    const firstDrain = worker.drain();
    await started.promise;

    await primary.handleContainerResourceThreshold({ ...payload, state: 'recovered' });
    await primary.handleContainerResourceThreshold({ ...payload, metric: 'memory' });
    await primary.handleContainerResourceThreshold({
      ...payload,
      container: { ...container, watcher: 'remote' },
    });
    await primary.handleContainerResourceThreshold({
      ...payload,
      container: { ...container, agent: 'nas' },
    });
    await primary.handleContainerResourceThreshold({
      ...payload,
      container: { ...container, id: 'c2' },
    });
    await secondary.handleContainerResourceThreshold(payload);
    await worker.drain();
    expect(sent).toEqual([
      'controller/local/c1/memory/firing',
      'controller/remote/c1/cpu/firing',
      'nas/local/c1/cpu/firing',
      'controller/local/c2/cpu/firing',
    ]);
    expect(sentToSecondary).toEqual(['controller/local/c1/cpu/firing']);

    settled.reject(new Error('in-flight failure'));
    await firstDrain;
    await worker.drain();
    expect(sent).toHaveLength(4);
    vi.setSystemTime(start + 30_000);
    await worker.drain();
    await worker.drain();
    expect(sent.slice(4)).toEqual([
      'controller/local/c1/cpu/firing',
      'controller/local/c1/cpu/recovered',
    ]);
  });

  test('a malformed resource row does not prevent valid transitions from reaching the worker', async () => {
    const destination = createDestination('primary');
    const worker = createWorker(destination);
    const delivered: string[] = [];
    vi.spyOn(destination, 'trigger').mockImplementation(recordDelivery(delivered));
    await destination.handleContainerResourceThreshold(payload);
    db.prepare('UPDATE notification_outbox SET payload = ?').run('invalid JSON');

    await destination.handleContainerResourceThreshold({ ...payload, state: 'recovered' });
    await worker.drain();

    expect(delivered).toEqual(['controller/local/c1/cpu/recovered']);
  });

  test('does not enqueue for disabled rules or action triggers', async () => {
    await createDestination('action', 'command').handleContainerResourceThreshold(payload);
    notificationStore.updateNotificationRule(ruleId, { enabled: false });
    await createDestination('primary').handleContainerResourceThreshold(payload);
    expect(outboxStore.findAllOutboxEntries()).toEqual([]);
  });
});
