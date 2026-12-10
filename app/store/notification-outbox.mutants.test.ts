import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import {
  _resetOutboxStoreForTests,
  createCollections,
  enqueueOutboxEntry,
  getOutboxEntry,
  markOutboxEntryAttempted,
  markOutboxEntryDelivered,
  requeueDeadLetterEntry,
} from './notification-outbox.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

const BASE_INPUT = {
  eventName: 'container.updated',
  payload: { image: 'nginx:latest' },
  triggerId: 'trigger-1',
};

let db: Database;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-01T10:00:00.000Z'));
  _resetOutboxStoreForTests();
  db = createMigratedMemoryDatabase();
  createCollections(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

describe('notification outbox row mapping', () => {
  test('a freshly stored entry has every optional column undefined, not the string "null"', () => {
    const entry = enqueueOutboxEntry(BASE_INPUT);
    const stored = getOutboxEntry(entry.id);
    expect(stored?.containerId).toBeUndefined();
    expect(stored?.lastError).toBeUndefined();
    expect(stored?.deliveredAt).toBeUndefined();
    expect(stored?.failedAt).toBeUndefined();
  });

  test('a stored container id round-trips', () => {
    const entry = enqueueOutboxEntry({ ...BASE_INPUT, containerId: 'container-9' });
    expect(getOutboxEntry(entry.id)?.containerId).toBe('container-9');
  });
});

describe('notification outbox delivery state transitions', () => {
  test('a failed attempt below the limit keeps the entry pending with no failure time', () => {
    const entry = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 3 });
    const updated = markOutboxEntryAttempted(entry.id, {
      error: 'boom',
      nextAttemptAt: '2026-03-01T10:05:00.000Z',
    });
    expect(updated?.status).toBe('pending');
    expect(updated?.attempts).toBe(1);
    expect(updated?.failedAt).toBeUndefined();
    expect(updated?.deliveredAt).toBeUndefined();
    expect(updated?.lastError).toBe('boom');
    expect(updated?.nextAttemptAt).toBe('2026-03-01T10:05:00.000Z');
  });

  test('the attempt that reaches maxAttempts dead-letters the entry at the current time', () => {
    const entry = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 2 });
    markOutboxEntryAttempted(entry.id, { error: 'one', nextAttemptAt: '2026-03-01T10:01:00.000Z' });
    vi.setSystemTime(new Date('2026-03-01T10:02:00.000Z'));
    const updated = markOutboxEntryAttempted(entry.id, {
      error: 'two',
      nextAttemptAt: '2026-03-01T10:03:00.000Z',
    });
    expect(updated?.status).toBe('dead-letter');
    expect(updated?.attempts).toBe(2);
    expect(updated?.failedAt).toBe('2026-03-01T10:02:00.000Z');
    expect(updated?.lastError).toBe('two');
  });

  test('a further attempt on a dead-lettered entry keeps it dead-lettered and moves failedAt', () => {
    const entry = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 1 });
    markOutboxEntryAttempted(entry.id, { error: 'one', nextAttemptAt: '2026-03-01T10:01:00.000Z' });
    vi.setSystemTime(new Date('2026-03-01T11:00:00.000Z'));
    const updated = markOutboxEntryAttempted(entry.id, {
      error: 'two',
      nextAttemptAt: '2026-03-01T11:01:00.000Z',
    });
    expect(updated?.status).toBe('dead-letter');
    expect(updated?.attempts).toBe(2);
    expect(updated?.failedAt).toBe('2026-03-01T11:00:00.000Z');
  });

  test('attempting one entry leaves every other entry alone', () => {
    const first = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 1 });
    const second = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 1 });
    markOutboxEntryAttempted(first.id, { error: 'x', nextAttemptAt: '2026-03-01T10:01:00.000Z' });
    expect(getOutboxEntry(second.id)).toEqual(second);
  });

  test('delivery stamps deliveredAt at the current time and keeps failedAt empty', () => {
    const entry = enqueueOutboxEntry(BASE_INPUT);
    markOutboxEntryAttempted(entry.id, {
      error: 'flaky',
      nextAttemptAt: '2026-03-01T10:01:00.000Z',
    });
    vi.setSystemTime(new Date('2026-03-01T10:30:00.000Z'));
    const delivered = markOutboxEntryDelivered(entry.id);
    expect(delivered?.status).toBe('delivered');
    expect(delivered?.attempts).toBe(2);
    expect(delivered?.deliveredAt).toBe('2026-03-01T10:30:00.000Z');
    expect(delivered?.lastError).toBeUndefined();
    expect(delivered?.failedAt).toBeUndefined();
  });

  test('delivering one entry leaves every other entry alone', () => {
    const first = enqueueOutboxEntry(BASE_INPUT);
    const second = enqueueOutboxEntry(BASE_INPUT);
    markOutboxEntryDelivered(first.id);
    expect(getOutboxEntry(second.id)).toEqual(second);
  });

  test('requeue clears the dead-letter state of that entry only', () => {
    const first = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 1 });
    const second = enqueueOutboxEntry({ ...BASE_INPUT, maxAttempts: 1 });
    markOutboxEntryAttempted(first.id, { error: 'x', nextAttemptAt: '2026-03-01T10:01:00.000Z' });
    markOutboxEntryAttempted(second.id, { error: 'y', nextAttemptAt: '2026-03-01T10:01:00.000Z' });

    const requeued = requeueDeadLetterEntry(first.id, '2026-03-01T12:00:00.000Z');

    expect(requeued?.status).toBe('pending');
    expect(requeued?.attempts).toBe(0);
    expect(requeued?.nextAttemptAt).toBe('2026-03-01T12:00:00.000Z');
    expect(requeued?.failedAt).toBeUndefined();
    expect(requeued?.lastError).toBeUndefined();
    expect(getOutboxEntry(second.id)?.status).toBe('dead-letter');
    expect(getOutboxEntry(second.id)?.attempts).toBe(1);
  });

  test('requeue refuses a delivered entry', () => {
    const entry = enqueueOutboxEntry(BASE_INPUT);
    markOutboxEntryDelivered(entry.id);
    expect(requeueDeadLetterEntry(entry.id)).toBeUndefined();
    expect(getOutboxEntry(entry.id)?.status).toBe('delivered');
  });
});
