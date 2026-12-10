import { createMigratedMemoryDatabase } from '../../../test/sqlite-db.js';
import type { Database } from '../driver.js';
import { parseLokiDatabase } from '../loki-json.js';
import { backupsImporter } from './backups.js';

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../log/index.js', () => ({
  default: { child: () => mockLog },
}));

function snapshotOf(documents: Record<string, unknown>[]) {
  return parseLokiDatabase(
    JSON.stringify({
      collections: [{ name: 'backups', data: documents.map((data) => ({ data })) }],
    }),
    'dd.json',
  );
}

function backup(overrides: Record<string, unknown> = {}) {
  return {
    id: 'b1',
    containerName: 'web',
    imageName: 'library/web',
    imageTag: 'one',
    timestamp: '2026-01-01T00:00:00.000Z',
    triggerName: 'docker.default',
    ...overrides,
  };
}

function insertContainer(db: Database, id: string, name: string, identityKey: string) {
  db.prepare(
    `INSERT INTO containers
       (id, identity_key, name, display_name, status, watcher, image_name, image_tag_value, image)
     VALUES (?, ?, ?, ?, 'running', 'local', 'library/web', 'one', '{}')`,
  ).run(id, identityKey, name, name);
}

describe('store/db/importers/backups mutants', () => {
  let db: Database;
  const recordSkipped = vi.fn();

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    mockLog.info.mockReset();
    mockLog.warn.mockReset();
    recordSkipped.mockReset();
  });

  afterEach(() => {
    db.close();
  });

  function run(documents: Record<string, unknown>[]): number {
    return backupsImporter.importInto({
      db,
      snapshot: snapshotOf(documents),
      sessionDocuments: [],
      recordSkipped,
    });
  }

  function identityOf(id: string) {
    return (
      db.prepare('SELECT container_identity_key AS k FROM backups WHERE id = ?').get(id) as {
        k: string | null;
      }
    ).k;
  }

  test('backfills identity from a single matching container and logs the count', () => {
    insertContainer(db, 'c1', 'web', 'watcher-web');
    expect(run([backup({ id: 'b1' }), backup({ id: 'b2' })])).toBe(2);
    expect(identityOf('b1')).toBe('watcher-web');
    expect(identityOf('b2')).toBe('watcher-web');
    expect(mockLog.info).toHaveBeenCalledTimes(1);
    expect(mockLog.info).toHaveBeenCalledWith(
      'Backfilled the container identity of 2 legacy backup row(s) by name',
    );
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('leaves identity NULL for a name with no match and warns with the count', () => {
    expect(run([backup({ id: 'b1' }), backup({ id: 'b2' }), backup({ id: 'b3' })])).toBe(3);
    expect(identityOf('b1')).toBeNull();
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
    expect(mockLog.warn).toHaveBeenCalledWith(
      '3 legacy backup row(s) left without a container identity: the container name matched none or more than one imported container',
    );
    expect(mockLog.info).not.toHaveBeenCalled();
  });

  test('an ambiguous name (two identities) stays NULL and counts as unresolved', () => {
    insertContainer(db, 'c1', 'web', 'watcher-a-web');
    insertContainer(db, 'c2', 'web', 'watcher-b-web');
    expect(run([backup()])).toBe(1);
    expect(identityOf('b1')).toBeNull();
    expect(mockLog.warn).toHaveBeenCalledTimes(1);
    expect(mockLog.warn.mock.calls[0][0]).toMatch(/^1 legacy backup row/);
  });

  test('two containers sharing one identity still resolve', () => {
    insertContainer(db, 'c1', 'web', 'shared');
    insertContainer(db, 'c2', 'web', 'shared');
    run([backup()]);
    expect(identityOf('b1')).toBe('shared');
  });

  test('only the matching name is considered', () => {
    insertContainer(db, 'c1', 'other', 'watcher-other');
    run([backup()]);
    expect(identityOf('b1')).toBeNull();
  });

  test('an empty-string recorded identity is treated as missing and backfilled', () => {
    insertContainer(db, 'c1', 'web', 'watcher-web');
    run([backup({ containerIdentityKey: '' })]);
    expect(identityOf('b1')).toBe('watcher-web');
  });

  test('a non-string recorded identity is ignored', () => {
    insertContainer(db, 'c1', 'web', 'watcher-web');
    run([backup({ containerIdentityKey: 42 })]);
    expect(identityOf('b1')).toBe('watcher-web');
  });

  test('a recorded identity wins over the name lookup and is not counted', () => {
    insertContainer(db, 'c1', 'web', 'watcher-web');
    run([backup({ containerIdentityKey: 'recorded' })]);
    expect(identityOf('b1')).toBe('recorded');
    expect(mockLog.info).not.toHaveBeenCalled();
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('counts backfilled and unresolved separately in one run', () => {
    insertContainer(db, 'c1', 'web', 'watcher-web');
    run([backup({ id: 'b1' }), backup({ id: 'b2', containerName: 'ghost' })]);
    expect(mockLog.info.mock.calls[0][0]).toContain('identity of 1 legacy');
    expect(mockLog.warn.mock.calls[0][0]).toMatch(/^1 legacy/);
  });

  test('stays quiet when every row has a recorded identity', () => {
    run([backup({ containerIdentityKey: 'k' })]);
    expect(mockLog.info).not.toHaveBeenCalled();
    expect(mockLog.warn).not.toHaveBeenCalled();
  });

  test('skipped rows are counted and do not feed the log counters', () => {
    expect(run([backup({ id: undefined }), backup({ timestamp: 5 })])).toBe(0);
    expect(recordSkipped).toHaveBeenCalledTimes(2);
    expect(recordSkipped).toHaveBeenCalledWith('backups');
    expect(mockLog.warn).not.toHaveBeenCalled();
    expect(mockLog.info).not.toHaveBeenCalled();
  });

  test('non-string optional fields import as NULL', () => {
    run([backup({ containerId: 7, imageDigest: { a: 1 }, containerIdentityKey: 'k' })]);
    expect(db.prepare('SELECT container_id AS c, image_digest AS d FROM backups').get()).toEqual({
      c: null,
      d: null,
    });
  });

  test('an empty string field still counts as a present string', () => {
    expect(run([backup({ imageTag: '', containerIdentityKey: 'k' })])).toBe(1);
    expect(recordSkipped).not.toHaveBeenCalled();
  });
});
