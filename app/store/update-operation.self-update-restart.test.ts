import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IN_PROGRESS_CONTAINER_UPDATE_OPERATION_PHASES } from '../model/container-update-operation.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

vi.mock('../event/index.js', () => ({
  emitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
}));

/**
 * Restart recovery for a self-update row, at every persisted in-progress phase.
 *
 * The outgoing process dies mid-update, so the new process never resumes the
 * transition itself. The helper container owns it. The store either leaves a
 * fresh row for the helper's finalize callback or expires a stale one. Neither
 * path touches Docker, so the old container is never removed by recovery.
 */

const NOW = new Date('2026-03-10T12:00:00.000Z');
const MINUTE_MS = 60_000;
const SELF_UPDATE_GRACE_MS = 10 * MINUTE_MS;

// Phases a self-update row can hold once the helper owns the transition.
const HELPER_OWNED_PHASES = [
  'prepare',
  'renamed',
  'new-created',
  'old-stopped',
  'new-started',
  'health-gate',
  'health-gate-passed',
] as const;

const openDatabases: Database[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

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

function seedSelfUpdate(database: Database, id: string, phase: string, ageMs: number): void {
  const row = updateOperation.buildImportedUpdateOperationRow({
    id,
    kind: 'self-update',
    watcher: 'watcher-test',
    containerName: 'drydock',
    status: 'in-progress',
    phase,
    createdAt: new Date(NOW.getTime() - ageMs).toISOString(),
    updatedAt: new Date(NOW.getTime() - ageMs).toISOString(),
  });
  if (!row) {
    throw new Error('invalid seed row');
  }
  updateOperation.insertImportedUpdateOperationRow(database, row);
}

function storedRow(database: Database, id: string) {
  return database.prepare('SELECT * FROM update_operations WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
}

describe('self-update restart recovery by persisted phase', () => {
  test('the helper-owned phases are all real in-progress phases', () => {
    for (const phase of HELPER_OWNED_PHASES) {
      expect(IN_PROGRESS_CONTAINER_UPDATE_OPERATION_PHASES).toContain(phase);
    }
  });

  test.each(HELPER_OWNED_PHASES)(
    'a fresh %s self-update survives the restart so the helper can finalize it',
    (phase) => {
      const database = createDb();
      seedSelfUpdate(database, `fresh-${phase}`, phase, 2 * MINUTE_MS);

      updateOperation.createCollections(database);

      expect(storedRow(database, `fresh-${phase}`)).toMatchObject({
        status: 'in-progress',
        phase,
        completed_at: null,
      });
      expect(updateOperation.getFreshSelfUpdateOperationById(`fresh-${phase}`)).toMatchObject({
        status: 'in-progress',
        phase,
      });
    },
  );

  test.each(HELPER_OWNED_PHASES)(
    'a %s self-update left past the grace window is expired, not retried',
    (phase) => {
      const database = createDb();
      seedSelfUpdate(database, `stale-${phase}`, phase, SELF_UPDATE_GRACE_MS + 1);

      updateOperation.createCollections(database);

      expect(storedRow(database, `stale-${phase}`)).toMatchObject({
        status: 'expired',
        last_error:
          'Marked expired after orphaned active operation was found during process restart while in progress',
      });
      expect(updateOperation.listActiveOperations()).toEqual([]);
    },
  );

  test.each(IN_PROGRESS_CONTAINER_UPDATE_OPERATION_PHASES)(
    'a stale %s self-update is never re-queued for a second attempt',
    (phase) => {
      const database = createDb();
      seedSelfUpdate(database, `requeue-${phase}`, phase, SELF_UPDATE_GRACE_MS + 1);

      updateOperation.createCollections(database);

      const row = storedRow(database, `requeue-${phase}`);
      expect(row?.status).toBe('expired');
      expect(row?.recovered_at ?? null).toBeNull();
    },
  );
});
