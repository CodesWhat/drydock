import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

vi.mock('../event/index.js', () => ({
  emitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
}));

const WATCHER = 'watcher-test';
const NOW = new Date('2026-03-10T12:00:00.000Z');
const MINUTE_MS = 60_000;
const ACTIVE_TTL_MS = 30 * MINUTE_MS;
const SELF_UPDATE_GRACE_MS = 10 * MINUTE_MS;
const RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;
const IDENTITY = `::${WATCHER}::web`;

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

function storedRow(database: Database, id: string) {
  return database.prepare('SELECT * FROM update_operations WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
}

describe('update-operation active TTL', () => {
  let database: Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createDb();
    updateOperation.createCollections(database);
  });

  test('an operation exactly at the TTL is still active and one millisecond older is expired', () => {
    seedRow(database, {
      id: 'queued-edge',
      containerId: 'c-queued',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-ACTIVE_TTL_MS),
      updatedAt: isoAt(-ACTIVE_TTL_MS),
    });
    seedRow(database, {
      id: 'running-edge',
      containerId: 'c-running',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-ACTIVE_TTL_MS),
      updatedAt: isoAt(-ACTIVE_TTL_MS),
    });

    expect(updateOperation.listActiveOperations().map((op) => op.id)).toEqual(
      expect.arrayContaining(['queued-edge', 'running-edge']),
    );
    expect(storedRow(database, 'queued-edge')?.status).toBe('queued');
    expect(storedRow(database, 'running-edge')?.status).toBe('in-progress');

    vi.setSystemTime(new Date(NOW.getTime() + 1));

    expect(updateOperation.listActiveOperations()).toEqual([]);
    expect(storedRow(database, 'queued-edge')).toMatchObject({
      status: 'expired',
      last_error: `Marked expired after exceeding active update TTL (${ACTIVE_TTL_MS}ms) while queued`,
    });
    expect(storedRow(database, 'running-edge')).toMatchObject({
      status: 'expired',
      last_error: `Marked expired after exceeding active update TTL (${ACTIVE_TTL_MS}ms) while in progress`,
    });
  });

  test('an expired operation keeps its earlier error ahead of the expiry message', () => {
    seedRow(database, {
      id: 'stale-with-error',
      status: 'in-progress',
      phase: 'prepare',
      lastError: 'pull stalled',
      createdAt: isoAt(-2 * ACTIVE_TTL_MS),
      updatedAt: isoAt(-2 * ACTIVE_TTL_MS),
    });

    updateOperation.listActiveOperations();

    expect(storedRow(database, 'stale-with-error')?.last_error).toBe(
      `pull stalled; Marked expired after exceeding active update TTL (${ACTIVE_TTL_MS}ms) while in progress`,
    );
  });

  test('stale operations are dropped from the by-identity lookup and the freshest active wins across statuses', () => {
    seedRow(database, {
      id: 'stale-running',
      containerId: 'c-1',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-3 * ACTIVE_TTL_MS),
      updatedAt: isoAt(-3 * ACTIVE_TTL_MS),
    });
    seedRow(database, {
      id: 'older-queued',
      containerId: 'c-1',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-5 * MINUTE_MS),
      updatedAt: isoAt(-5 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'newer-running',
      containerId: 'c-1',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-2 * MINUTE_MS),
      updatedAt: isoAt(-2 * MINUTE_MS),
    });

    expect(updateOperation.getActiveOperationByContainerIdentity(IDENTITY)?.id).toBe(
      'newer-running',
    );
    expect(storedRow(database, 'stale-running')?.status).toBe('expired');
  });

  test('the by-identity lookup returns a newer queued operation over an older in-progress one', () => {
    seedRow(database, {
      id: 'older-running',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-8 * MINUTE_MS),
      updatedAt: isoAt(-8 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'newer-queued',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-1 * MINUTE_MS),
      updatedAt: isoAt(-1 * MINUTE_MS),
    });

    expect(updateOperation.getActiveOperationByContainerIdentity(IDENTITY)?.id).toBe(
      'newer-queued',
    );
  });

  test('active operations are listed newest first across statuses with stale ones excluded', () => {
    seedRow(database, {
      id: 'queued-old',
      containerName: 'a',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-9 * MINUTE_MS),
      updatedAt: isoAt(-9 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'running-mid',
      containerName: 'b',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-5 * MINUTE_MS),
      updatedAt: isoAt(-5 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'queued-new',
      containerName: 'c',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-1 * MINUTE_MS),
      updatedAt: isoAt(-1 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'running-stale',
      containerName: 'd',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-4 * ACTIVE_TTL_MS),
      updatedAt: isoAt(-4 * ACTIVE_TTL_MS),
    });

    expect(updateOperation.listActiveOperations().map((op) => op.id)).toEqual([
      'queued-new',
      'running-mid',
      'queued-old',
    ]);
  });

  test('another active operation counts only when it is fresh and not the excluded one', () => {
    seedRow(database, {
      id: 'self',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-1 * MINUTE_MS),
      updatedAt: isoAt(-1 * MINUTE_MS),
    });
    seedRow(database, {
      id: 'stale-other',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-4 * ACTIVE_TTL_MS),
      updatedAt: isoAt(-4 * ACTIVE_TTL_MS),
    });

    expect(updateOperation.hasOtherActiveOperationByContainerIdentity(IDENTITY, 'self')).toBe(
      false,
    );

    seedRow(database, {
      id: 'live-other',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-2 * MINUTE_MS),
      updatedAt: isoAt(-2 * MINUTE_MS),
    });

    expect(updateOperation.hasOtherActiveOperationByContainerIdentity(IDENTITY, 'self')).toBe(true);
  });
});

describe('update-operation self-update grace window', () => {
  let database: Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createDb();
    updateOperation.createCollections(database);
  });

  function seedSelfUpdate(id: string, status: string) {
    seedRow(database, {
      id,
      kind: 'self-update',
      status,
      phase: status === 'queued' ? 'queued' : 'prepare',
      createdAt: isoAt(-SELF_UPDATE_GRACE_MS),
      updatedAt: isoAt(-SELF_UPDATE_GRACE_MS),
    });
  }

  test('an active self-update exactly at the grace window is returned untouched', () => {
    seedSelfUpdate('self-edge', 'in-progress');

    const fresh = updateOperation.getFreshSelfUpdateOperationById('self-edge');

    expect(fresh?.status).toBe('in-progress');
    expect(storedRow(database, 'self-edge')?.status).toBe('in-progress');
  });

  test('an active self-update one millisecond past the grace window is expired', () => {
    seedSelfUpdate('self-late', 'in-progress');
    vi.setSystemTime(new Date(NOW.getTime() + 1));

    const fresh = updateOperation.getFreshSelfUpdateOperationById('self-late');

    expect(fresh?.status).toBe('expired');
    expect(fresh?.lastError).toBe(
      'Self-update operation exceeded the grace window without finalization',
    );
    expect(storedRow(database, 'self-late')?.status).toBe('expired');
  });
});

describe('update-operation retention sweep', () => {
  test('terminal rows older than the retention window are deleted, the boundary row and newer rows stay', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const database = createDb();
    const terminal = [
      ['succeeded', 'succeeded'],
      ['failed', 'failed'],
      ['rolled-back', 'rolled-back'],
      ['expired', 'expired'],
      ['skipped-dependency', 'skipped-dependency'],
    ] as const;
    for (const [status, phase] of terminal) {
      seedRow(database, {
        id: `${status}-fresh`,
        status,
        phase,
        createdAt: isoAt(-MINUTE_MS),
        updatedAt: isoAt(-MINUTE_MS),
        completedAt: isoAt(-MINUTE_MS),
      });
      seedRow(database, {
        id: `${status}-edge`,
        status,
        phase,
        createdAt: isoAt(-RETENTION_MS),
        updatedAt: isoAt(-RETENTION_MS),
        completedAt: isoAt(-RETENTION_MS),
      });
      seedRow(database, {
        id: `${status}-old`,
        status,
        phase,
        createdAt: isoAt(-RETENTION_MS - 1),
        updatedAt: isoAt(-RETENTION_MS - 1),
        completedAt: isoAt(-RETENTION_MS - 1),
      });
    }

    updateOperation.createCollections(database);

    for (const [status] of terminal) {
      expect(storedRow(database, `${status}-fresh`), `${status}-fresh`).toBeDefined();
      expect(storedRow(database, `${status}-edge`), `${status}-edge`).toBeDefined();
      expect(storedRow(database, `${status}-old`), `${status}-old`).toBeUndefined();
    }
  });
});

describe('update-operation startup reconciliation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  test('a self-update exactly at the grace window survives restart and one past it is expired', () => {
    const database = createDb();
    seedRow(database, {
      id: 'self-edge',
      kind: 'self-update',
      containerName: 'edge',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-SELF_UPDATE_GRACE_MS),
      updatedAt: isoAt(-SELF_UPDATE_GRACE_MS),
    });
    seedRow(database, {
      id: 'self-late',
      kind: 'self-update',
      containerName: 'late',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: isoAt(-SELF_UPDATE_GRACE_MS - 1),
      updatedAt: isoAt(-SELF_UPDATE_GRACE_MS - 1),
    });

    updateOperation.createCollections(database);

    expect(storedRow(database, 'self-edge')).toMatchObject({
      status: 'in-progress',
      updated_at: isoAt(-SELF_UPDATE_GRACE_MS),
    });
    expect(storedRow(database, 'self-late')).toMatchObject({
      status: 'expired',
      last_error:
        'Marked expired after orphaned active operation was found during process restart while in progress',
    });
  });

  test('a queued self-update and a pulling self-update are expired as orphans', () => {
    const database = createDb();
    seedRow(database, {
      id: 'self-queued',
      kind: 'self-update',
      containerName: 'q',
      status: 'queued',
      phase: 'queued',
      createdAt: isoAt(-MINUTE_MS),
      updatedAt: isoAt(-MINUTE_MS),
    });
    seedRow(database, {
      id: 'self-pulling',
      kind: 'self-update',
      containerName: 'p',
      status: 'in-progress',
      phase: 'pulling',
      createdAt: isoAt(-MINUTE_MS),
      updatedAt: isoAt(-MINUTE_MS),
    });

    updateOperation.createCollections(database);

    expect(storedRow(database, 'self-queued')).toMatchObject({
      status: 'expired',
      last_error:
        'Marked expired after orphaned active operation was found during process restart while queued',
    });
    expect(storedRow(database, 'self-pulling')).toMatchObject({
      status: 'expired',
      last_error:
        'Marked expired after orphaned active operation was found during process restart while in progress',
    });
  });

  test('an ordinary fresh in-progress operation is refreshed, a pulling one is re-queued, a queued one is untouched', () => {
    const database = createDb();
    const created = isoAt(-5 * MINUTE_MS);
    seedRow(database, {
      id: 'running',
      containerName: 'running',
      status: 'in-progress',
      phase: 'prepare',
      createdAt: created,
      updatedAt: created,
    });
    seedRow(database, {
      id: 'pulling',
      containerName: 'pulling',
      status: 'in-progress',
      phase: 'pulling',
      lastError: 'transient',
      createdAt: created,
      updatedAt: created,
    });
    seedRow(database, {
      id: 'waiting',
      containerName: 'waiting',
      status: 'queued',
      phase: 'queued',
      createdAt: created,
      updatedAt: created,
    });

    updateOperation.createCollections(database);

    expect(storedRow(database, 'running')).toMatchObject({
      status: 'in-progress',
      phase: 'prepare',
      updated_at: NOW.toISOString(),
      recovered_at: NOW.toISOString(),
    });
    expect(storedRow(database, 'pulling')).toMatchObject({
      status: 'queued',
      phase: 'queued',
      last_error: null,
      updated_at: NOW.toISOString(),
      recovered_at: NOW.toISOString(),
    });
    expect(storedRow(database, 'waiting')).toMatchObject({
      status: 'queued',
      phase: 'queued',
      updated_at: created,
      recovered_at: null,
    });
  });
});

describe('update-operation recent succeeded lookups', () => {
  const SINCE_MS = 10 * MINUTE_MS;
  let database: Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    database = createDb();
    updateOperation.createCollections(database);
  });

  function seedSucceeded(id: string, completedAtOffsetMs: number) {
    seedRow(database, {
      id,
      status: 'succeeded',
      phase: 'succeeded',
      createdAt: isoAt(completedAtOffsetMs - MINUTE_MS),
      updatedAt: isoAt(completedAtOffsetMs),
      completedAt: isoAt(completedAtOffsetMs),
    });
  }

  test('an operation completed exactly at the cutoff counts and one millisecond older does not', () => {
    seedSucceeded('edge', -SINCE_MS);
    seedSucceeded('late', -SINCE_MS - 1);

    expect(
      updateOperation.getRecentTerminalSucceededOperationByContainerIdentity(IDENTITY, SINCE_MS)
        ?.id,
    ).toBe('edge');
    expect(updateOperation.listRecentSucceededOperations(SINCE_MS).map((op) => op.id)).toEqual([
      'edge',
    ]);
  });
});
