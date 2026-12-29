import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const mocks = vi.hoisted(() => ({ recordAuditEvent: vi.fn() }));

vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: mocks.recordAuditEvent }));

import { registerContainerUpdateApplied, registerContainerUpdateFailed } from '../event/index.js';
import * as updateOperation from '../store/update-operation.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;

const container = {
  id: 'c1',
  name: 'web',
  watcher: 'local',
  image: { id: PREVIOUS, name: 'me/web' },
  buildRecreate: { buildId: 'build-1', imageId: IMAGE, tag: 'me/web:stable', actor: 'ann' },
};

let database: Database;

function queue(overrides: Record<string, unknown> = {}) {
  return updateOperation.insertOperation({
    id: 'op-1',
    containerName: 'web',
    containerId: 'c1',
    container: container as never,
    status: 'queued',
    phase: 'queued',
    ...overrides,
  });
}

function entry(result: string, status: string) {
  return {
    action: 'container-update',
    status,
    container: expect.objectContaining({ id: 'c1', name: 'web' }),
    containerImage: 'me/web:stable',
    fromVersion: `sha256:${'b'.repeat(12)}`,
    toVersion: `sha256:${'a'.repeat(12)}`,
    details: `build=build-1 operation=op-1 result=${result}`,
    actor: 'ann',
  };
}

function audits() {
  return mocks.recordAuditEvent.mock.calls.map(([audit]) => audit);
}

/** Age every row past the active-operation TTL. */
function age() {
  database.prepare("UPDATE update_operations SET updated_at = '2000-01-01T00:00:00.000Z'").run();
}

beforeEach(() => {
  vi.resetAllMocks();
  database = createMigratedMemoryDatabase();
  updateOperation.createCollections(database);
});

afterEach(() => database.close());

describe('the final audit of a recreation from a build', () => {
  test.each([
    [{ status: 'succeeded' }, 'succeeded', 'success'],
    [{ status: 'succeeded', phase: 'dryrun' }, 'dryrun', 'info'],
    [{ status: 'failed' }, 'failed', 'error'],
    [{ status: 'rolled-back' }, 'rolled-back', 'error'],
    [{ status: 'skipped-dependency' }, 'skipped-dependency', 'error'],
    [{ status: 'expired' }, 'expired', 'error'],
  ])('is written once when the operation ends (%j)', (patch, result, status) => {
    queue();
    expect(audits()).toStrictEqual([]);

    updateOperation.markOperationTerminal('op-1', patch as never);
    updateOperation.markOperationTerminal('op-1', { status: 'failed' });

    expect(audits()).toStrictEqual([entry(result, status)]);
  });

  test('waits for the deferred reconciliation to end a deferred rollback', () => {
    queue();
    updateOperation.updateOperation('op-1', { status: 'in-progress', phase: 'rollback-deferred' });
    expect(audits()).toStrictEqual([]);

    updateOperation.markOperationTerminal('op-1', { status: 'rolled-back' });

    expect(audits()).toStrictEqual([entry('rolled-back', 'error')]);
  });

  test('is written for an operation that startup recovery expires', () => {
    queue({ status: 'in-progress', phase: 'prepare' });
    age();

    updateOperation.createCollections(database);
    expect(updateOperation.listActiveOperations()).toHaveLength(1);
    age();
    expect(updateOperation.listActiveOperations()).toStrictEqual([]);

    expect(audits()).toStrictEqual([entry('expired', 'error')]);
  });

  test('does not expire a queued recreation while a dispatcher holds it', () => {
    queue();
    updateOperation.holdRecreation('op-1');
    age();

    expect(updateOperation.listActiveOperations()).toHaveLength(1);
    expect(audits()).toStrictEqual([]);

    updateOperation.releaseRecreation('op-1');

    expect(updateOperation.listActiveOperations()).toStrictEqual([]);
    expect(audits()).toStrictEqual([entry('expired', 'error')]);
  });

  test.each([
    ['succeeded', registerContainerUpdateApplied],
    ['failed', registerContainerUpdateFailed],
  ] as const)('keeps the admin out of the %s event', async (status, register) => {
    const received = vi.fn();
    const deregister = register(received);
    queue();
    updateOperation.markOperationTerminal('op-1', { status });
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
    deregister();

    const { buildRecreate: _marker, ...visible } = container;
    expect(received.mock.calls[0][0].container).toStrictEqual(visible);
    expect(updateOperation.getOperationById('op-1')?.container).toStrictEqual(container);
  });

  test('writes nothing for an ordinary update', () => {
    queue({ container: { id: 'c1', name: 'web', watcher: 'local' } });
    updateOperation.markOperationTerminal('op-1', { status: 'succeeded' });
    queue({ id: 'op-2', container: undefined });
    updateOperation.markOperationTerminal('op-2', { status: 'failed' });

    expect(audits()).toStrictEqual([]);
  });

  test('closes the operation even when the audit cannot be written', () => {
    mocks.recordAuditEvent.mockImplementation(() => {
      throw new Error('audit closed');
    });
    queue();

    expect(updateOperation.markOperationTerminal('op-1', { status: 'succeeded' })).toMatchObject({
      status: 'succeeded',
    });
  });
});
