import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Container } from '../model/container.js';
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

const WATCHER = 'watcher-test';
const BY_ID_SQL = 'SELECT * FROM update_operations WHERE id = ?';

const openDatabases: Database[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    database.close();
  }
});

function createDb(): Database {
  const database = createMigratedMemoryDatabase();
  openDatabases.push(database);
  return database;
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

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** Record every SQL string handed to `prepare`, still running the real statements. */
function recordPreparedSql(database: Database): string[] {
  const seen: string[] = [];
  const realPrepare = database.prepare.bind(database);
  database.prepare = ((sql: string) => {
    seen.push(sql);
    return realPrepare(sql);
  }) as Database['prepare'];
  return seen;
}

/** Make the by-id row read return rows that lack the given columns entirely. */
function dropColumnsFromByIdReads(database: Database, columns: string[]): void {
  const realPrepare = database.prepare.bind(database);
  database.prepare = ((sql: string) => {
    const statement = realPrepare(sql);
    if (sql !== BY_ID_SQL) {
      return statement;
    }
    return {
      ...statement,
      get: (...parameters: unknown[]) => {
        const row = statement.get(...(parameters as never[]));
        if (!row) {
          return row;
        }
        const copy = { ...row } as Record<string, unknown>;
        for (const column of columns) {
          delete copy[column];
        }
        return copy;
      },
    };
  }) as Database['prepare'];
}

describe('update-operation stored column mapping', () => {
  let database: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    database = createDb();
    updateOperation.createCollections(database);
  });

  test('an operation without optional state stores NULL and reads those fields back as undefined', () => {
    const inserted = insertInProgress();

    expect(
      database
        .prepare(
          'SELECT batch_id, queue_position, queue_total, old_container_was_running, old_container_stopped, cancel_requested, completed_at, container_snapshot, portainer_recovery FROM update_operations WHERE id = ?',
        )
        .get(inserted.id),
    ).toEqual({
      batch_id: null,
      queue_position: null,
      queue_total: null,
      old_container_was_running: null,
      old_container_stopped: null,
      cancel_requested: 0,
      completed_at: null,
      container_snapshot: null,
      portainer_recovery: null,
    });

    const stored = asRecord(updateOperation.getOperationById(inserted.id));
    expect(stored.batchId).toBeUndefined();
    expect(stored.queuePosition).toBeUndefined();
    expect(stored.queueTotal).toBeUndefined();
    expect(stored.oldContainerWasRunning).toBeUndefined();
    expect(stored.oldContainerStopped).toBeUndefined();
    expect(stored.completedAt).toBeUndefined();
    expect(stored.container).toBeUndefined();
    expect(stored.portainerRecovery).toBeUndefined();
    expect(stored.cancelRequested).toBe(false);
  });

  test('explicit false and zero are stored as values, distinct from absent', () => {
    const inserted = insertInProgress({
      oldContainerWasRunning: false,
      oldContainerStopped: true,
      queuePosition: 0,
      queueTotal: 1,
      batchId: 'batch-1',
    });

    expect(
      database
        .prepare(
          'SELECT old_container_was_running, old_container_stopped, queue_position, queue_total FROM update_operations WHERE id = ?',
        )
        .get(inserted.id),
    ).toEqual({
      old_container_was_running: 0,
      old_container_stopped: 1,
      queue_position: 0,
      queue_total: 1,
    });

    const stored = asRecord(updateOperation.getOperationById(inserted.id));
    expect(stored.oldContainerWasRunning).toBe(false);
    expect(stored.oldContainerStopped).toBe(true);
    expect(stored.queuePosition).toBe(0);
    expect(stored.queueTotal).toBe(1);
  });

  test('replacementNeverStarted is stored on the row and cleared by a reopen', () => {
    const inserted = insertInProgress();
    updateOperation.updateOperation(inserted.id, { replacementNeverStarted: true });

    expect(asRecord(updateOperation.getOperationById(inserted.id)).replacementNeverStarted).toBe(
      true,
    );

    updateOperation.markOperationTerminal(inserted.id, { status: 'failed', phase: 'failed' });
    updateOperation.reopenTerminalOperation(inserted.id, { status: 'in-progress' });

    expect(
      asRecord(updateOperation.getOperationById(inserted.id)).replacementNeverStarted,
    ).toBeUndefined();
  });

  test('a row read that lacks the nullable columns still maps to undefined and cancelRequested false', () => {
    const inserted = insertInProgress({ batchId: 'batch-1', queuePosition: 1, queueTotal: 2 });
    dropColumnsFromByIdReads(database, [
      'container_identity_key',
      'container_id',
      'new_container_id',
      'old_container_id',
      'old_name',
      'temp_name',
      'kind',
      'batch_id',
      'queue_position',
      'queue_total',
      'trigger_name',
      'agent',
      'watcher',
      'from_version',
      'to_version',
      'target_image',
      'rollback_reason',
      'last_error',
      'skipped_dependency_reason',
      'blocking_container_id',
      'blocking_operation_id',
      'cancel_requested',
      'old_container_was_running',
      'old_container_stopped',
      'replacement_never_started',
      'helper_lifecycle_owner',
      'finalize_secret_hash',
      'completed_at',
      'recovered_at',
      'container_snapshot',
      'portainer_recovery',
      'rollback_recovery',
    ]);

    const stored = asRecord(updateOperation.getOperationById(inserted.id));

    expect(stored.containerName).toBe('web');
    for (const field of [
      'containerIdentityKey',
      'containerId',
      'newContainerId',
      'oldContainerId',
      'oldName',
      'tempName',
      'kind',
      'batchId',
      'queuePosition',
      'queueTotal',
      'triggerName',
      'agent',
      'watcher',
      'fromVersion',
      'toVersion',
      'targetImage',
      'rollbackReason',
      'lastError',
      'skippedDependencyReason',
      'blockingContainerId',
      'blockingOperationId',
      'oldContainerWasRunning',
      'oldContainerStopped',
      'replacementNeverStarted',
      'helperLifecycleOwner',
      'finalizeSecretHash',
      'completedAt',
      'recoveredAt',
      'container',
      'portainerRecovery',
    ]) {
      expect(stored[field], field).toBeUndefined();
    }
    expect(stored.cancelRequested).toBe(false);
  });

  test('an UPDATE never rewrites the primary key and the upsert never reassigns it', () => {
    const prepared = recordPreparedSql(database);
    const inserted = insertInProgress();
    updateOperation.updateOperation(inserted.id, { lastError: 'note' });

    const updateSql = prepared.find((sql) => sql.startsWith('UPDATE update_operations SET'));
    expect(updateSql).toBeDefined();
    expect(updateSql).toMatch(/^UPDATE update_operations SET container_identity_key = \?/);
    expect(updateSql?.match(/\bid = \?/g)).toHaveLength(1);
    expect(updateSql).toMatch(/WHERE id = \?$/);

    const row = updateOperation.buildImportedUpdateOperationRow({
      id: 'imported-1',
      containerName: 'web',
      status: 'queued',
      phase: 'queued',
      createdAt: '2026-03-10T12:00:00.000Z',
      updatedAt: '2026-03-10T12:00:00.000Z',
    });
    updateOperation.insertImportedUpdateOperationRow(database, row!);
    const upsertSql = prepared.find((sql) => sql.includes('ON CONFLICT(id) DO UPDATE SET'));
    expect(upsertSql).toBeDefined();
    expect(upsertSql).toMatch(
      /DO UPDATE SET container_identity_key = excluded\.container_identity_key/,
    );
    expect(upsertSql).not.toMatch(/\bid = excluded\.id\b/);
  });
});

describe('update-operation insert container snapshot handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateOperation.createCollections(createDb());
  });

  test('a snapshot with no empty agent or watcher is stored by reference, not cloned', () => {
    const container = { id: 'c1', name: 'web', agent: 'edge', watcher: 'local' } as Container;

    const inserted = updateOperation.insertOperation({
      containerName: 'web',
      container,
    });

    expect(asRecord(inserted).container).toBe(container);
  });

  test('a null container snapshot is tolerated and stored as no identity source', () => {
    const inserted = updateOperation.insertOperation({
      containerName: 'web',
      watcher: WATCHER,
      container: null as unknown as Container,
    });

    expect(inserted.containerIdentityKey).toBe(`::${WATCHER}::web`);
    expect(updateOperation.getOperationById(inserted.id)?.id).toBe(inserted.id);
  });
});

describe('update-operation active patches', () => {
  let database: Database;

  beforeEach(() => {
    vi.clearAllMocks();
    database = createDb();
    updateOperation.createCollections(database);
  });

  test('patching an unrelated field leaves the current phase alone', () => {
    const inserted = insertInProgress({ phase: 'health-gate' });

    const patched = updateOperation.updateOperation(inserted.id, { lastError: 'transient' });

    expect(patched?.phase).toBe('health-gate');
    expect(updateOperation.getOperationById(inserted.id)?.phase).toBe('health-gate');
  });

  test('a portainer recovery descriptor in a patch is persisted and returned', () => {
    const inserted = insertInProgress();
    const recovery = { stackId: 7, endpointId: 2 };

    const patched = updateOperation.updateOperation(inserted.id, { portainerRecovery: recovery });

    expect(asRecord(patched).portainerRecovery).toEqual(recovery);
    expect(asRecord(updateOperation.getOperationById(inserted.id)).portainerRecovery).toEqual(
      recovery,
    );
    expect(
      database
        .prepare('SELECT portainer_recovery FROM update_operations WHERE id = ?')
        .get(inserted.id),
    ).toEqual({ portainer_recovery: JSON.stringify(recovery) });
  });

  test('a patch that omits the portainer recovery descriptor keeps the stored one', () => {
    const inserted = insertInProgress({ portainerRecovery: { stackId: 7 } });

    const patched = updateOperation.updateOperation(inserted.id, { phase: 'renamed' });

    expect(asRecord(patched).portainerRecovery).toEqual({ stackId: 7 });
    expect(asRecord(updateOperation.getOperationById(inserted.id)).portainerRecovery).toEqual({
      stackId: 7,
    });
  });

  test('an explicit undefined portainer recovery descriptor clears it and drops the key', () => {
    const inserted = insertInProgress({ portainerRecovery: { stackId: 7 } });

    const patched = updateOperation.updateOperation(inserted.id, {
      portainerRecovery: undefined,
    });

    expect(Object.hasOwn(patched as object, 'portainerRecovery')).toBe(false);
    expect(
      database
        .prepare('SELECT portainer_recovery FROM update_operations WHERE id = ?')
        .get(inserted.id),
    ).toEqual({ portainer_recovery: null });
    expect(asRecord(updateOperation.getOperationById(inserted.id)).portainerRecovery).toBe(
      undefined,
    );
  });

  test('change events carry lastError and rollbackReason only when they hold text', () => {
    const inserted = insertInProgress();

    const lastPayload = () => mockEmitUpdateOperationChanged.mock.lastCall?.[0];

    updateOperation.updateOperation(inserted.id, { lastError: '', rollbackReason: '' });
    expect(lastPayload().lastError).toBeUndefined();
    expect(lastPayload().rollbackReason).toBeUndefined();

    updateOperation.updateOperation(inserted.id, { lastError: '   ', rollbackReason: ' \t ' });
    expect(lastPayload().lastError).toBeUndefined();
    expect(lastPayload().rollbackReason).toBeUndefined();

    updateOperation.updateOperation(inserted.id, {
      lastError: 'pull failed',
      rollbackReason: 'health gate',
    });
    expect(lastPayload().lastError).toBe('pull failed');
    expect(lastPayload().rollbackReason).toBe('health gate');
  });
});

describe('update-operation reopen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateOperation.createCollections(createDb());
  });

  function terminalOperation() {
    const inserted = insertInProgress({ oldContainerStopped: true });
    updateOperation.markOperationTerminal(inserted.id, { status: 'failed' });
    return inserted;
  }

  test('reopening with oldContainerStopped false stores false', () => {
    const terminal = terminalOperation();

    const reopened = updateOperation.reopenTerminalOperation(terminal.id, {
      status: 'in-progress',
      phase: 'prepare',
      oldContainerStopped: false,
    });

    expect(asRecord(reopened).oldContainerStopped).toBe(false);
    expect(asRecord(updateOperation.getOperationById(terminal.id)).oldContainerStopped).toBe(false);
  });

  test('reopening without oldContainerStopped clears the stale flag', () => {
    const terminal = terminalOperation();

    const reopened = updateOperation.reopenTerminalOperation(terminal.id, {
      status: 'in-progress',
      phase: 'prepare',
    });

    expect(asRecord(reopened).oldContainerStopped).toBeUndefined();
    expect(asRecord(updateOperation.getOperationById(terminal.id)).oldContainerStopped).toBe(
      undefined,
    );
  });
});

describe('update-operation imported rows', () => {
  const validDocument = {
    id: 'imported-1',
    containerName: 'web',
    status: 'queued',
    phase: 'queued',
    createdAt: '2026-03-10T12:00:00.000Z',
    updatedAt: '2026-03-10T12:00:00.000Z',
  };

  test('a complete document builds a row', () => {
    expect(updateOperation.buildImportedUpdateOperationRow(validDocument)).toMatchObject({
      id: 'imported-1',
      container_name: 'web',
      status: 'queued',
    });
  });

  test.each(['id', 'containerName', 'status', 'phase', 'createdAt', 'updatedAt'])(
    'a document whose %s is missing or not a string is skipped',
    (field) => {
      expect(
        updateOperation.buildImportedUpdateOperationRow({ ...validDocument, [field]: 42 }),
      ).toBeUndefined();
      const { [field]: _omitted, ...withoutField } = validDocument as Record<string, unknown>;
      expect(updateOperation.buildImportedUpdateOperationRow(withoutField)).toBeUndefined();
    },
  );

  test('a non-object document is skipped', () => {
    expect(updateOperation.buildImportedUpdateOperationRow(undefined)).toBeUndefined();
    expect(updateOperation.buildImportedUpdateOperationRow(0)).toBeUndefined();
  });
});

describe('update-operation active lookup by container id', () => {
  test('an empty container id never matches a row stored with an empty container id', () => {
    const database = createDb();
    updateOperation.createCollections(database);
    const row = updateOperation.buildImportedUpdateOperationRow({
      id: 'empty-container-id',
      containerId: '',
      containerName: 'web',
      watcher: WATCHER,
      status: 'in-progress',
      phase: 'prepare',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    updateOperation.insertImportedUpdateOperationRow(database, row!);

    expect(updateOperation.getActiveOperationByContainerId('')).toBeUndefined();
    expect(updateOperation.getOperationsByContainerId('')).toEqual([]);
  });
});
