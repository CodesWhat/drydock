import { afterEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

const { mockEmitUpdateOperationChanged } = vi.hoisted(() => ({
  mockEmitUpdateOperationChanged: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../event/index.js', () => ({
  emitUpdateOperationChanged: mockEmitUpdateOperationChanged,
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
}));

const openDatabases: Database[] = [];

afterEach(() => {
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
