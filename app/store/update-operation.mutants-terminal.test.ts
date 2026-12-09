import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

const {
  mockEmitBatchUpdateCompleted,
  mockEmitContainerUpdateApplied,
  mockEmitContainerUpdateFailed,
  mockEmitUpdateOperationChanged,
} = vi.hoisted(() => ({
  mockEmitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  mockEmitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  mockEmitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  mockEmitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../event/index.js', () => ({
  emitUpdateOperationChanged: mockEmitUpdateOperationChanged,
  emitBatchUpdateCompleted: mockEmitBatchUpdateCompleted,
  emitContainerUpdateApplied: mockEmitContainerUpdateApplied,
  emitContainerUpdateFailed: mockEmitContainerUpdateFailed,
}));

const WATCHER = 'watcher-test';
const NOW = new Date('2026-03-10T12:00:00.000Z');

const openDatabases: Database[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const database of openDatabases.splice(0)) {
    database.close();
  }
});

function createDb(): Database {
  const database = createMigratedMemoryDatabase();
  openDatabases.push(database);
  return database;
}

function seedRow(database: Database, data: Record<string, unknown>): void {
  const row = updateOperation.buildImportedUpdateOperationRow({
    watcher: WATCHER,
    containerName: 'web',
    ...data,
  });
  if (!row) {
    throw new Error('invalid seed row');
  }
  updateOperation.insertImportedUpdateOperationRow(database, row);
}

function isoAt(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function insertInProgress(overrides: Record<string, unknown> = {}) {
  return updateOperation.insertOperation({
    containerName: 'web',
    containerId: 'container-1',
    watcher: WATCHER,
    status: 'in-progress',
    phase: 'prepare',
    ...overrides,
  } as Parameters<typeof updateOperation.insertOperation>[0]);
}

describe('update-operation terminal lifecycle events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateOperation.createCollections(createDb());
  });

  function failedPayload(): Record<string, unknown> {
    expect(mockEmitContainerUpdateFailed).toHaveBeenCalledTimes(1);
    return mockEmitContainerUpdateFailed.mock.calls[0][0];
  }

  test('a failed operation with blank lastError reports the generic failure message', () => {
    for (const lastError of ['', '   ', undefined]) {
      mockEmitContainerUpdateFailed.mockClear();
      const inserted = insertInProgress();
      updateOperation.markOperationTerminal(inserted.id, { status: 'failed', lastError });
      expect(failedPayload().error).toBe('Update failed');
    }
  });

  test('a failed operation reports its own lastError text', () => {
    const inserted = insertInProgress();
    updateOperation.markOperationTerminal(inserted.id, {
      status: 'failed',
      lastError: 'registry unreachable',
    });
    expect(failedPayload().error).toBe('registry unreachable');
  });

  test('a rolled-back operation with blank lastError reports the rollback message', () => {
    for (const lastError of ['', '  ', undefined]) {
      mockEmitContainerUpdateFailed.mockClear();
      const inserted = insertInProgress();
      updateOperation.markOperationTerminal(inserted.id, { status: 'rolled-back', lastError });
      expect(failedPayload().error).toBe('Update rolled back');
    }
  });

  test('a rolled-back operation reports its own lastError text', () => {
    const inserted = insertInProgress();
    updateOperation.markOperationTerminal(inserted.id, {
      status: 'rolled-back',
      lastError: 'health gate timed out',
    });
    expect(failedPayload().error).toBe('health gate timed out');
  });

  test('the failure event carries rollbackReason only when it holds text', () => {
    const withReason = insertInProgress();
    updateOperation.markOperationTerminal(withReason.id, {
      status: 'rolled-back',
      rollbackReason: 'health gate timed out',
    });
    expect(failedPayload().rollbackReason).toBe('health gate timed out');

    for (const rollbackReason of ['', '   ', undefined]) {
      mockEmitContainerUpdateFailed.mockClear();
      const inserted = insertInProgress();
      updateOperation.markOperationTerminal(inserted.id, { status: 'failed', rollbackReason });
      expect(Object.hasOwn(failedPayload(), 'rollbackReason')).toBe(false);
    }
  });

  test('a succeeded operation announces an applied update and no failure', () => {
    const inserted = insertInProgress();
    updateOperation.markOperationTerminal(inserted.id, { status: 'succeeded' });

    expect(mockEmitContainerUpdateApplied).toHaveBeenCalledTimes(1);
    expect(mockEmitContainerUpdateFailed).not.toHaveBeenCalled();
  });

  test('expired and skipped-dependency operations announce neither applied nor failed', () => {
    const expired = insertInProgress();
    updateOperation.markOperationTerminal(expired.id, { status: 'expired' });
    const skipped = insertInProgress({ containerId: 'container-2' });
    updateOperation.markOperationTerminal(skipped.id, {
      status: 'skipped-dependency',
      skippedDependencyReason: 'upstream-failed',
    });

    expect(updateOperation.getOperationById(expired.id)?.status).toBe('expired');
    expect(updateOperation.getOperationById(skipped.id)?.status).toBe('skipped-dependency');
    expect(mockEmitContainerUpdateApplied).not.toHaveBeenCalled();
    expect(mockEmitContainerUpdateFailed).not.toHaveBeenCalled();
  });
});

describe('update-operation terminal completedAt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    updateOperation.createCollections(createDb());
  });

  test('an explicit completedAt is stored as given', () => {
    const inserted = insertInProgress();
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));

    const terminal = updateOperation.markOperationTerminal(inserted.id, {
      status: 'succeeded',
      completedAt: '2026-03-10T11:59:00.000Z',
    });

    expect(terminal?.completedAt).toBe('2026-03-10T11:59:00.000Z');
    expect(updateOperation.getOperationById(inserted.id)?.completedAt).toBe(
      '2026-03-10T11:59:00.000Z',
    );
  });

  test('a blank or missing completedAt falls back to the transition time', () => {
    for (const completedAt of ['', '   ', undefined]) {
      const inserted = insertInProgress();
      vi.setSystemTime(new Date(NOW.getTime() + 90_000));

      const terminal = updateOperation.markOperationTerminal(inserted.id, {
        status: 'failed',
        completedAt,
      });

      expect(terminal?.completedAt).toBe(isoAt(90_000));
      expect(updateOperation.getOperationById(inserted.id)?.completedAt).toBe(isoAt(90_000));
      vi.setSystemTime(NOW);
    }
  });
});

describe('update-operation batch completion durations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    updateOperation.createCollections(createDb());
  });

  test('sums each member against its own completion time and reports a missing containerId as empty', () => {
    const first = insertInProgress({ containerName: 'nginx', batchId: 'batch-d' });
    const second = insertInProgress({
      containerName: 'redis',
      containerId: undefined,
      batchId: 'batch-d',
    });

    vi.setSystemTime(new Date(NOW.getTime() + 1_000));
    updateOperation.markOperationTerminal(first.id, { status: 'succeeded' });
    expect(mockEmitBatchUpdateCompleted).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(NOW.getTime() + 5_000));
    updateOperation.markOperationTerminal(second.id, { status: 'failed' });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0]).toMatchObject({
      batchId: 'batch-d',
      total: 2,
      succeeded: 1,
      failed: 1,
      durationMs: 6_000,
      items: [
        {
          operationId: first.id,
          containerId: 'container-1',
          containerName: 'nginx',
          status: 'succeeded',
        },
        { operationId: second.id, containerId: '', containerName: 'redis', status: 'failed' },
      ],
    });
  });

  test('a rolled-back member counts as failed in the completion summary', () => {
    const first = insertInProgress({ containerName: 'nginx', batchId: 'batch-rb' });
    const second = insertInProgress({ containerName: 'redis', batchId: 'batch-rb' });

    updateOperation.markOperationTerminal(first.id, { status: 'rolled-back' });
    updateOperation.markOperationTerminal(second.id, { status: 'expired' });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0]).toMatchObject({
      total: 1,
      succeeded: 0,
      failed: 1,
      items: [{ operationId: first.id, status: 'failed' }],
    });
  });

  test('a completion time before the creation time contributes zero duration', () => {
    const only = insertInProgress({
      batchId: 'batch-skew',
      createdAt: '2026-03-10T12:00:10.000Z',
    });

    updateOperation.markOperationTerminal(only.id, {
      status: 'succeeded',
      completedAt: '2026-03-10T12:00:00.000Z',
    });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0].durationMs).toBe(0);
  });

  test('an unparseable completedAt contributes zero duration instead of NaN', () => {
    const only = insertInProgress({ batchId: 'batch-nan' });

    updateOperation.markOperationTerminal(only.id, {
      status: 'succeeded',
      completedAt: 'not-a-date',
    });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0].durationMs).toBe(0);
  });
});

describe('update-operation batch rehydration after restart', () => {
  let database: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createDb();
  });

  function seedMember(id: string, status: string, extra: Record<string, unknown> = {}) {
    const terminal = status !== 'in-progress' && status !== 'queued';
    seedRow(database, {
      id,
      containerName: id,
      containerId: `container-${id}`,
      status,
      phase: status === 'in-progress' ? 'prepare' : status,
      batchId: 'batch-r',
      createdAt: isoAt(-60_000),
      updatedAt: isoAt(-1_000),
      ...(terminal ? { completedAt: isoAt(-1_000) } : {}),
      ...extra,
    });
  }

  test('completion lists only the rows that belong to the rehydrated batch', () => {
    seedMember('r1', 'in-progress', { queueTotal: 2 });
    seedMember('r2', 'succeeded', { queueTotal: 2 });
    // Unrelated terminal rows that must not be swept into the batch.
    seedRow(database, {
      id: 'x1',
      status: 'succeeded',
      phase: 'succeeded',
      createdAt: isoAt(-60_000),
      updatedAt: isoAt(-1_000),
      completedAt: isoAt(-1_000),
    });
    seedRow(database, {
      id: 'y1',
      status: 'failed',
      phase: 'failed',
      batchId: 'batch-other',
      createdAt: isoAt(-60_000),
      updatedAt: isoAt(-1_000),
      completedAt: isoAt(-1_000),
    });
    updateOperation.createCollections(database);

    updateOperation.markOperationTerminal('r1', { status: 'succeeded' });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    const payload = mockEmitBatchUpdateCompleted.mock.calls[0][0];
    expect(payload.batchId).toBe('batch-r');
    expect(payload.total).toBe(2);
    expect(payload.items.map((item: { operationId: string }) => item.operationId)).toEqual([
      'r1',
      'r2',
    ]);
  });

  test('only positive queueTotal values count toward the expected batch size', () => {
    seedMember('r1', 'in-progress', { queueTotal: 5 });
    seedMember('r2', 'succeeded');
    seedMember('r3', 'succeeded', { queueTotal: 0 });
    seedMember('r4', 'succeeded', { queueTotal: -1 });
    seedMember('r5', 'succeeded', { queueTotal: 5 });
    updateOperation.createCollections(database);

    updateOperation.markOperationTerminal('r1', { status: 'succeeded' });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0].total).toBe(5);
  });

  test('a batch whose recorded size does not match the surviving rows emits no completion', () => {
    seedMember('r1', 'in-progress', { queueTotal: 3 });
    seedMember('r2', 'succeeded', { queueTotal: 3 });
    updateOperation.createCollections(database);

    updateOperation.markOperationTerminal('r1', { status: 'succeeded' });

    expect(mockEmitBatchUpdateCompleted).not.toHaveBeenCalled();
  });

  test('a batch whose members disagree on the recorded size emits no completion', () => {
    seedMember('r1', 'in-progress', { queueTotal: 2 });
    seedMember('r2', 'succeeded', { queueTotal: 3 });
    updateOperation.createCollections(database);

    updateOperation.markOperationTerminal('r1', { status: 'succeeded' });

    expect(mockEmitBatchUpdateCompleted).not.toHaveBeenCalled();
  });
});
