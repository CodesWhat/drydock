import fs from 'node:fs';
import path from 'node:path';
import { createContainerFixture } from '../test/helpers.js';
import { createTemporaryStoreDirectory } from '../test/sqlite-db.js';
import { openDatabase } from './db/driver.js';
import { MIGRATIONS, migrate } from './db/migrations.js';

const { warn, config } = vi.hoisted(() => ({
  warn: vi.fn(),
  config: { path: '' },
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn }),
  },
}));

vi.mock('../configuration/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../configuration/index.js')>()),
  getStoreConfiguration: () => config,
}));

function seedOperation(store: typeof import('./update-operation.js')) {
  return store.insertOperation({
    id: 'agent-update',
    containerId: 'web-id',
    containerName: 'web',
    status: 'in-progress',
    phase: 'renamed',
    triggerName: 'docker.update',
    container: {
      id: 'web-id',
      name: 'web',
      watcher: 'local',
      details: { env: [{ key: 'DB_PASSWORD', value: 'private-value' }] },
    } as never,
  });
}

async function loadStore(storePath: string) {
  config.path = storePath;
  vi.resetModules();
  warn.mockClear();
  return {
    store: await import('./index.js'),
    operations: await import('./update-operation.js'),
    containers: await import('./container.js'),
  };
}

test('uses a private durable SQLite file for operations and keeps inventory in memory', async () => {
  const directory = path.join(createTemporaryStoreDirectory(), 'store');
  const file = path.join(directory, 'agent-updates.sqlite');
  const { store, operations, containers } = await loadStore(directory);

  await store.init({ memory: true, agentUpdates: true });
  expect(store.isMemoryStore()).toBe(true);
  seedOperation(operations);
  containers.insertContainer(
    createContainerFixture({ id: 'web-id', name: 'web', watcher: 'local' }),
  );
  expect(containers.getContainer('web-id')).toBeDefined();

  // Reinitializing the store closes its old journal and opens the same file.
  await store.init({ memory: true, agentUpdates: true });
  expect(containers.getContainersRaw()).toEqual([]);
  expect(operations.getOperationById('agent-update')).toMatchObject({
    status: 'in-progress',
    phase: 'renamed',
    container: { id: 'web-id', watcher: 'local' },
  });
  expect(JSON.stringify(operations.getOperationById('agent-update'))).not.toContain(
    'private-value',
  );
  expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
  for (const suffix of ['', '-wal', '-shm']) {
    expect(fs.statSync(file + suffix).mode & 0o777).toBe(0o600);
  }
  expect(fs.existsSync(path.join(directory, 'dd.sqlite'))).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

test.each([
  'unwritable directory',
  'cannot open file',
  'read-only file',
  'newer schema',
  'failed migration',
  'corrupt file',
])('warns once and keeps accepting operations in memory with %s', async (failure) => {
  const parent = createTemporaryStoreDirectory();
  const directory = failure === 'unwritable directory' ? path.join(parent, 'store') : parent;
  const file = path.join(directory, 'agent-updates.sqlite');
  if (failure === 'unwritable directory') {
    fs.chmodSync(parent, 0o500);
  } else if (failure === 'cannot open file') {
    fs.mkdirSync(file);
  } else if (failure === 'corrupt file') {
    fs.writeFileSync(file, 'This is not a database');
  } else {
    const db = openDatabase(file);
    try {
      if (failure === 'newer schema') {
        migrate(db, [...MIGRATIONS, { version: 999, note: 'future', sql: 'SELECT 1' }]);
        db.pragma('journal_mode', 'DELETE');
      } else if (failure === 'read-only file') {
        migrate(db);
      } else {
        migrate(db, MIGRATIONS.slice(0, -1));
        db.exec('ALTER TABLE update_operations ADD COLUMN replacement_never_started INTEGER');
        db.pragma('journal_mode', 'DELETE');
      }
    } finally {
      db.close();
    }
    if (failure === 'read-only file') {
      fs.chmodSync(file, 0o400);
    }
  }
  const original =
    fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file) : undefined;
  const { store, operations } = await loadStore(directory);

  await store.init({ memory: true, agentUpdates: true });

  expect(store.isMemoryStore()).toBe(true);
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining(file));
  expect(warn.mock.calls[0][0]).toEqual(
    expect.stringContaining('an update interrupted by an agent restart will not be recovered'),
  );
  seedOperation(operations);
  expect(operations.getOperationById('agent-update')?.status).toBe('in-progress');
  if (original) {
    expect(fs.readFileSync(file)).toEqual(original);
  }
  fs.chmodSync(parent, 0o700);
});

test('closes persisted standalone rollback and self-update records without replay', async () => {
  const directory = createTemporaryStoreDirectory();
  const { store, operations } = await loadStore(directory);
  await store.init({ memory: true, agentUpdates: true });
  for (const kind of ['rollback', 'self-update'] as const) {
    operations.insertOperation({
      id: kind,
      kind,
      containerName: 'web',
      status: 'in-progress',
      phase: 'prepare',
    });
  }
  await store.init({ memory: true, agentUpdates: true });
  expect(operations.listActiveOperations()).toEqual([]);
  for (const kind of ['rollback', 'self-update']) {
    expect(operations.getOperationById(kind)).toMatchObject({
      status: 'failed',
      lastError: expect.stringContaining('outcome could not be confirmed'),
    });
  }
});

test('falls back without replacing a journal with a damaged SQLite page', async () => {
  const directory = createTemporaryStoreDirectory();
  const file = path.join(directory, 'agent-updates.sqlite');
  const database = openDatabase(file);
  migrate(database);
  const rootPage = database
    .prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'settings'")
    .get();
  const position = (Number(rootPage?.rootpage) - 1) * Number(database.pragma('page_size'));
  database.close();
  const fd = fs.openSync(file, 'r+');
  try {
    fs.writeSync(fd, Buffer.from([0]), 0, 1, position);
  } finally {
    fs.closeSync(fd);
  }
  const original = fs.readFileSync(file);
  const { store, operations } = await loadStore(directory);

  await store.init({ memory: true, agentUpdates: true });

  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0][0]).toEqual(expect.stringContaining(file));
  seedOperation(operations);
  expect(fs.readFileSync(file)).toEqual(original);
});

test('still falls back if closing a failed journal also reports an error', async () => {
  const directory = createTemporaryStoreDirectory();
  const file = path.join(directory, 'agent-updates.sqlite');
  const { store, operations } = await loadStore(directory);
  const driver = await import('./db/driver.js');
  const open = driver.openDatabase;
  const mock = vi.spyOn(driver, 'openDatabase').mockImplementation((location, options) => {
    const database = open(location, options);
    if (location === file) {
      const close = database.close.bind(database);
      vi.spyOn(database, 'pragma').mockReturnValue('damaged page');
      vi.spyOn(database, 'close').mockImplementation(() => {
        close();
        throw new Error('close failed');
      });
    }
    return database;
  });
  try {
    await store.init({ memory: true, agentUpdates: true });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('close failed');
    seedOperation(operations);
    expect(operations.getOperationById('agent-update')).toBeDefined();
  } finally {
    mock.mockRestore();
  }
});
