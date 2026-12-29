import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Database } from '../store/db/driver.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';

const mocks = vi.hoisted(() => ({
  getContainer: vi.fn(),
  getState: vi.fn(),
  recordAuditEvent: vi.fn(),
}));

vi.mock('../store/container.js', () => ({ getContainer: mocks.getContainer }));
vi.mock('../registry/index.js', () => ({ getState: mocks.getState }));
vi.mock('../store/settings.js', () => ({ getUpdateMode: () => 'auto' }));
vi.mock('../store/group-policy.js', () => ({ withCurrentGroupPolicy: (value) => value }));
vi.mock('../api/audit-events.js', () => ({ recordAuditEvent: mocks.recordAuditEvent }));

import * as updateOperation from '../store/update-operation.js';
import { requestBuildRecreate } from './request-build-recreate.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PREVIOUS = `sha256:${'b'.repeat(64)}`;

const trigger = {
  type: 'docker',
  configuration: {},
  getId: () => 'docker.update',
  trigger: vi.fn(),
  recreateFromBuild: vi.fn(),
  getRollbackConfig: () => ({ autoRollback: false }),
  isScanGateActive: vi.fn(),
};

let database: Database;

beforeEach(() => {
  vi.resetAllMocks();
  database = createMigratedMemoryDatabase();
  updateOperation.createCollections(database);
  mocks.getContainer.mockReturnValue({
    id: 'c1',
    name: 'web',
    watcher: 'local',
    image: { id: PREVIOUS, name: 'me/web', tag: { value: 'stable' }, digest: { repo: 'sha256:p' } },
    updateAvailable: false,
    updateKind: { kind: 'unknown' },
  });
  mocks.getState.mockReturnValue({ trigger: { 'docker.update': trigger }, watcher: {} });
});

afterEach(() => database.close());

function request() {
  return requestBuildRecreate({
    plan: {
      buildId: 'build-1',
      hostId: 'docker.local',
      tag: 'me/web:stable',
      imageId: IMAGE,
      targets: [{ id: 'c1', name: 'web', previousImageId: PREVIOUS }],
    },
    validate: vi.fn(),
    actor: 'admin',
  });
}

/** Writes to existing rows fail until storage is repaired. */
function breakStorage() {
  database.exec(
    "CREATE TRIGGER refuse_writes BEFORE UPDATE ON update_operations BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
}

function repairStorage() {
  database.exec('DROP TRIGGER refuse_writes');
}

function age() {
  database.prepare("UPDATE update_operations SET updated_at = '2000-01-01T00:00:00.000Z'").run();
}

test('a row that could not be closed when abandoned expires once storage works', async () => {
  breakStorage();
  mocks.recordAuditEvent.mockImplementationOnce(() => {
    throw new Error('audit closed');
  });

  await expect(request()).rejects.toThrow('audit closed');
  repairStorage();
  expect(updateOperation.listActiveOperations()).toHaveLength(1);
  age();

  expect(updateOperation.listActiveOperations()).toStrictEqual([]);
});

test('a row the dispatcher could not close expires, one it still holds does not', async () => {
  let fail: (error: Error) => void = () => {};
  trigger.recreateFromBuild.mockImplementation(
    () => new Promise((_resolve, reject) => (fail = reject)),
  );

  await request();
  await new Promise((resolve) => setImmediate(resolve));
  age();
  expect(updateOperation.listActiveOperations()).toHaveLength(1);

  breakStorage();
  fail(new Error('engine unreachable'));
  await new Promise((resolve) => setImmediate(resolve));
  repairStorage();

  expect(updateOperation.listActiveOperations()).toStrictEqual([]);
});
