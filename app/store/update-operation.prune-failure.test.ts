import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  applied: vi.fn().mockResolvedValue(undefined),
  changed: vi.fn().mockResolvedValue(undefined),
  warn: vi.fn(),
}));

vi.mock('../event/index.js', () => ({
  emitBatchUpdateCompleted: vi.fn().mockResolvedValue(undefined),
  emitContainerUpdateApplied: mocks.applied,
  emitContainerUpdateFailed: vi.fn().mockResolvedValue(undefined),
  emitUpdateOperationChanged: mocks.changed,
}));
vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: mocks.warn, debug: vi.fn(), error: vi.fn() }) },
}));

import type { Container } from '../model/container.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as auditStore from './audit.js';
import type { Database } from './db/driver.js';
import * as updateOperation from './update-operation.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PRUNE_INTERVAL = 100;
let database: Database;

/** A row past the retention window, which the next sweep has to delete. */
function seedExpiredRow() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() - 400 * 24 * 60 * 60 * 1000);
  updateOperation.insertOperation({ id: 'expired', containerName: 'old', status: 'succeeded' });
  vi.useRealTimers();
}

function failPrune() {
  database.exec(
    "CREATE TRIGGER block_prune BEFORE DELETE ON update_operations BEGIN SELECT RAISE(ABORT, 'prune blocked'); END",
  );
}

function insert(id: string) {
  return updateOperation.insertOperation({
    id,
    containerName: 'web',
    status: 'in-progress',
    container: {
      name: 'web',
      watcher: 'local',
      image: { id: IMAGE, name: 'me/web' },
      buildRecreate: { buildId: 'build-1', imageId: IMAGE, tag: 'me/web:dev', actor: 'admin' },
    } as unknown as Container,
  });
}

/** One mutation short of the next sweep, counting the expired row and `earlier` inserts. */
function fillToInterval(earlier = 0) {
  for (let index = 0; index < PRUNE_INTERVAL - 2 - earlier; index += 1) {
    updateOperation.insertOperation({ id: `filler-${index}`, containerName: `filler-${index}` });
  }
}

beforeEach(() => {
  database = createMigratedMemoryDatabase();
  auditStore.createCollections(database);
  updateOperation.createCollections(database);
  seedExpiredRow();
  failPrune();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  database.close();
});

describe('update operation retention sweep failure', () => {
  test('an insert keeps its row and change event', () => {
    fillToInterval();

    expect(() => insert('op-1')).not.toThrow();

    expect(updateOperation.getOperationById('op-1')?.status).toBe('in-progress');
    expect(mocks.changed).toHaveBeenCalledWith(expect.objectContaining({ operationId: 'op-1' }));
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('prune blocked'));
  });

  test('a terminal mark keeps its row, events and audit row', () => {
    insert('op-1');
    fillToInterval(1);
    mocks.changed.mockClear();

    updateOperation.markOperationTerminal('op-1', { status: 'succeeded' });

    expect(updateOperation.getOperationById('op-1')?.status).toBe('succeeded');
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.changed).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-1', status: 'succeeded' }),
    );
    expect(mocks.applied).toHaveBeenCalledOnce();
    expect(auditStore.getRecentEntries(5)).toEqual([
      expect.objectContaining({ action: 'container-update', status: 'success' }),
    ]);
  });

  test('the next sweep waits for another interval', () => {
    fillToInterval();
    insert('op-1');
    insert('op-2');
    expect(mocks.warn).toHaveBeenCalledOnce();

    for (let index = 0; index < PRUNE_INTERVAL - 1; index += 1) {
      updateOperation.updateOperation('op-2', { phase: 'prepare' });
    }

    expect(mocks.warn).toHaveBeenCalledTimes(2);
  });

  test('startup carries on when the sweep fails', () => {
    expect(() => updateOperation.createCollections(database)).not.toThrow();
    expect(mocks.warn).toHaveBeenCalledOnce();
  });

  test('a failed save still throws', () => {
    database.exec(
      "CREATE TRIGGER block_save BEFORE INSERT ON update_operations BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );

    expect(() => insert('op-1')).toThrow('disk full');
    expect(mocks.changed).not.toHaveBeenCalledWith(
      expect.objectContaining({ operationId: 'op-1' }),
    );
  });
});
