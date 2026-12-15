import { afterEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

const { mockEmitUpdateOperationChanged, mockEmitBatchUpdateCompleted } = vi.hoisted(() => ({
  mockEmitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
  mockEmitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../event/index.js', () => ({
  emitUpdateOperationChanged: mockEmitUpdateOperationChanged,
  emitBatchUpdateCompleted: mockEmitBatchUpdateCompleted,
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
}));

const openDatabases: Database[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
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
    containerName: 'web',
    createdAt: '2026-03-10T12:00:00.000Z',
    updatedAt: '2026-03-10T12:00:00.000Z',
    ...data,
  });
  if (!row) {
    throw new Error('invalid seed row');
  }
  updateOperation.insertImportedUpdateOperationRow(database, row);
}

describe('imported operation identity key', () => {
  const base = {
    id: 'op-1',
    status: 'queued',
    phase: 'queued',
  };

  test('is derived from the watcher and container name when no snapshot is carried', () => {
    expect(
      updateOperation.buildImportedUpdateOperationRow({
        ...base,
        createdAt: '2026-03-10T12:00:00.000Z',
        updatedAt: '2026-03-10T12:00:00.000Z',
        containerName: 'web',
        watcher: 'local',
        agent: 'edge',
      })?.container_identity_key,
    ).toBe('edge::local::web');
  });

  test.each([
    ['no watcher', {}],
    ['an empty watcher', { watcher: '' }],
  ])('is null for %s', (_label, extra) => {
    expect(
      updateOperation.buildImportedUpdateOperationRow({
        ...base,
        createdAt: '2026-03-10T12:00:00.000Z',
        updatedAt: '2026-03-10T12:00:00.000Z',
        containerName: 'web',
        ...extra,
      })?.container_identity_key,
    ).toBeNull();
  });

  test('a primitive document is skipped', () => {
    expect(updateOperation.buildImportedUpdateOperationRow('not an object')).toBeUndefined();
  });
});

describe('startup reconciliation of active operations', () => {
  test('a queued operation is left untouched even when its stored phase says pulling', () => {
    const database = createDb();
    seedRow(database, {
      id: 'queued-pulling',
      watcher: 'local',
      status: 'queued',
      phase: 'pulling',
    });

    updateOperation.createCollections(database);

    const stored = database
      .prepare('SELECT status, phase, updated_at, recovered_at FROM update_operations WHERE id = ?')
      .get('queued-pulling');
    expect(stored).toEqual({
      status: 'queued',
      phase: 'pulling',
      updated_at: '2026-03-10T12:00:00.000Z',
      recovered_at: null,
    });
    expect(mockEmitUpdateOperationChanged).not.toHaveBeenCalled();
  });
});

const NOW = new Date('2026-03-10T12:00:00.000Z');
const MINUTE_MS = 60_000;
const IDENTITY = '::watcher-test::web';

function isoAt(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function seedWebRow(database: Database, data: Record<string, unknown>): void {
  seedRow(database, { watcher: 'watcher-test', containerName: 'web', ...data });
}

describe('active operation lookup by identity', () => {
  test('skips expired operations and returns the most recently updated live one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const database = createDb();
    updateOperation.createCollections(database);
    seedWebRow(database, {
      id: 'stale-queued',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-90 * MINUTE_MS),
      updatedAt: isoAt(-60 * MINUTE_MS),
    });
    seedWebRow(database, {
      id: 'older-queued',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-20 * MINUTE_MS),
      updatedAt: isoAt(-10 * MINUTE_MS),
    });
    seedWebRow(database, {
      id: 'newer-progress',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-20 * MINUTE_MS),
      updatedAt: isoAt(-5 * MINUTE_MS),
    });

    expect(updateOperation.getActiveOperationByContainerIdentity(IDENTITY)?.id).toBe(
      'newer-progress',
    );
  });
});

describe('recent succeeded operations', () => {
  function seedSucceeded(database: Database) {
    seedWebRow(database, {
      id: 'old-ok',
      status: 'succeeded',
      phase: 'succeeded',
      createdAt: isoAt(-130 * MINUTE_MS),
      updatedAt: isoAt(-120 * MINUTE_MS),
      completedAt: isoAt(-120 * MINUTE_MS),
    });
    seedWebRow(database, {
      id: 'new-ok',
      status: 'succeeded',
      phase: 'succeeded',
      createdAt: isoAt(-3 * MINUTE_MS),
      updatedAt: isoAt(-1 * MINUTE_MS),
      completedAt: isoAt(-1 * MINUTE_MS),
    });
  }

  test('the identity lookup leaves out a succeeded operation completed before the window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const database = createDb();
    updateOperation.createCollections(database);
    seedSucceeded(database);

    expect(
      updateOperation.getRecentTerminalSucceededOperationByContainerIdentity(
        IDENTITY,
        10 * MINUTE_MS,
      )?.id,
    ).toBe('new-ok');
    expect(
      updateOperation.getRecentTerminalSucceededOperationByContainerIdentity(
        IDENTITY,
        MINUTE_MS / 2,
      ),
    ).toBeUndefined();
  });

  test('the list leaves out a succeeded operation completed before the window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const database = createDb();
    updateOperation.createCollections(database);
    seedSucceeded(database);

    expect(
      updateOperation.listRecentSucceededOperations(10 * MINUTE_MS).map((op) => op.id),
    ).toEqual(['new-ok']);
  });
});

describe('batch completion bookkeeping', () => {
  test('finishing an operation whose batch is not registered emits no batch event', () => {
    const database = createDb();
    updateOperation.createCollections(database);
    seedWebRow(database, {
      id: 'ghost-member',
      status: 'in-progress',
      phase: 'prepare',
      batchId: 'ghost-batch',
    });

    expect(() =>
      updateOperation.markOperationTerminal('ghost-member', { status: 'failed' }),
    ).not.toThrow();
    expect(mockEmitBatchUpdateCompleted).not.toHaveBeenCalled();
  });

  test('a finished member with no completedAt of its own is timed to the closing completion', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const database = createDb();
    updateOperation.createCollections(database);
    const first = updateOperation.insertOperation({
      containerName: 'web',
      watcher: 'watcher-test',
      status: 'in-progress',
      phase: 'prepare',
      batchId: 'timed-batch',
      createdAt: isoAt(-30_000),
    } as Parameters<typeof updateOperation.insertOperation>[0]);
    const second = updateOperation.insertOperation({
      containerName: 'web-2',
      watcher: 'watcher-test',
      status: 'in-progress',
      phase: 'prepare',
      batchId: 'timed-batch',
      createdAt: isoAt(-30_000),
    } as Parameters<typeof updateOperation.insertOperation>[0]);
    updateOperation.markOperationTerminal(first.id, {
      status: 'succeeded',
      completedAt: isoAt(-10_000),
    });
    database.prepare('UPDATE update_operations SET completed_at = NULL WHERE id = ?').run(first.id);

    updateOperation.markOperationTerminal(second.id, {
      status: 'failed',
      completedAt: NOW.toISOString(),
    });

    expect(mockEmitBatchUpdateCompleted).toHaveBeenCalledTimes(1);
    expect(mockEmitBatchUpdateCompleted.mock.calls[0][0]).toMatchObject({
      batchId: 'timed-batch',
      total: 2,
      durationMs: 60_000,
    });
  });
});
