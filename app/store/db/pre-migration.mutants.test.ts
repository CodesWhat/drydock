import fs from 'node:fs';
import path from 'node:path';
import { createTemporaryStoreDirectory } from '../../test/sqlite-db.js';
import { type Database, openDatabase } from './driver.js';
import { MIGRATIONS, migrate } from './migrations.js';
import { prepareDatabaseForMigration, StoreSnapshotError } from './pre-migration.js';

const { logMock, strayLogMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  strayLogMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

// Only a logger bound to the store.db component reaches logMock.
vi.mock('../../log/index.js', () => ({
  default: {
    child: (bindings?: { component?: string }) =>
      bindings?.component === 'store.db' ? logMock : strayLogMock,
  },
}));

describe('store/db/pre-migration mutants', () => {
  let directory: string;
  let databasePath: string;
  let db: Database;

  const olderMigrations = MIGRATIONS.slice(0, -1);
  const olderVersion = olderMigrations.at(-1)?.version;

  function names(): string[] {
    return fs.readdirSync(directory).sort();
  }

  function touch(name: string) {
    fs.writeFileSync(path.join(directory, name), 'x');
  }

  function failOnVacuum(failure: Error) {
    const real = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      if (sql.startsWith('VACUUM INTO')) {
        throw failure;
      }
      return real(sql);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    directory = createTemporaryStoreDirectory();
    databasePath = path.join(directory, 'dd.sqlite');
    db = openDatabase(databasePath);
    migrate(db, olderMigrations);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('snapshot retention', () => {
    test('orders by the timestamp in the name, not by the version or the file name', () => {
      touch('dd.sqlite.pre-migration-v9-20260101T000000000Z');
      touch('dd.sqlite.pre-migration-v10-20260301T000000000Z');
      touch('dd.sqlite.pre-migration-v100-20260201T000000000Z');

      const snapshotPath = prepareDatabaseForMigration(db, databasePath, {
        retain: 2,
        now: () => new Date('2026-04-01T00:00:00.000Z'),
      }) as string;

      expect(names().filter((name) => name.includes('.pre-migration-'))).toStrictEqual(
        [path.basename(snapshotPath), 'dd.sqlite.pre-migration-v10-20260301T000000000Z'].sort(),
      );
    });

    test('retain 0 removes every recognised snapshot, including the new one', () => {
      touch('dd.sqlite.pre-migration-v1-20260101T000000000Z');
      const snapshotPath = prepareDatabaseForMigration(db, databasePath, { retain: 0 });
      expect(snapshotPath).toBeDefined();
      expect(names().filter((name) => name.includes('.pre-migration-'))).toStrictEqual([]);
    });

    test.each([
      ['trailing text after the stamp', 'dd.sqlite.pre-migration-v1-20260101T000000000Z.bak'],
      ['a stamp with a one-digit date', 'dd.sqlite.pre-migration-1T123456789Z'],
      ['a short date', 'dd.sqlite.pre-migration-v1-2026101T000000000Z'],
      ['a short time', 'dd.sqlite.pre-migration-v1-20260101T1Z'],
      ['a non-digit date', 'dd.sqlite.pre-migration-abcdefghT123456789Z'],
      ['a non-digit time', 'dd.sqlite.pre-migration-v1-20260101Tabcdefghi' + 'Z'],
      ['no stamp', 'dd.sqlite.pre-migration-v1'],
    ])('never deletes a file with %s', (_label, name) => {
      touch(name);
      prepareDatabaseForMigration(db, databasePath, { retain: 0 });
      expect(names()).toContain(name);
    });

    test('deletes with force so a vanished file is not an error', () => {
      touch('dd.sqlite.pre-migration-v1-20260101T000000000Z');
      const rmSync = vi.spyOn(fs, 'rmSync');
      prepareDatabaseForMigration(db, databasePath, { retain: 0 });
      expect(rmSync).toHaveBeenCalledWith(
        path.join(directory, 'dd.sqlite.pre-migration-v1-20260101T000000000Z'),
        { force: true },
      );
    });

    test('a failed delete is logged with the name and the error, and later deletes still run', () => {
      touch('dd.sqlite.pre-migration-v1-20260101T000000000Z');
      touch('dd.sqlite.pre-migration-v1-20260102T000000000Z');
      const real = fs.rmSync.bind(fs);
      vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        if (String(target).endsWith('20260102T000000000Z')) {
          throw new Error('locked');
        }
        return real(target, options);
      });

      prepareDatabaseForMigration(db, databasePath, { retain: 0 });

      expect(strayLogMock.warn).not.toHaveBeenCalled();
      expect(logMock.warn).toHaveBeenCalledWith(
        'Could not delete old store snapshot dd.sqlite.pre-migration-v1-20260102T000000000Z: Error: locked',
      );
      expect(names()).not.toContain('dd.sqlite.pre-migration-v1-20260101T000000000Z');
    });
  });

  describe('snapshot failure', () => {
    test('wraps the original error as the cause and names the error class', () => {
      const failure = new Error('disk full');
      failOnVacuum(failure);

      let thrown: unknown;
      try {
        prepareDatabaseForMigration(db, databasePath, {
          now: () => new Date('2026-10-22T15:30:45.123Z'),
        });
      } catch (error) {
        thrown = error;
      }

      const snapshotPath = `${databasePath}.pre-migration-v${olderVersion}-20261022T153045123Z`;
      expect(thrown).toBeInstanceOf(StoreSnapshotError);
      expect((thrown as StoreSnapshotError).name).toBe('StoreSnapshotError');
      expect((thrown as StoreSnapshotError).cause).toBe(failure);
      expect((thrown as StoreSnapshotError).message).toBe(
        `Could not write the pre-migration snapshot ${snapshotPath}: disk full. ` +
          'Refusing to migrate the store without a restore point. Free disk space or fix permissions on the store directory, then restart.',
      );
    });

    test('keeps a non-Error cause and stringifies it', () => {
      const error = new StoreSnapshotError('/snap', 'disk on fire');
      expect(error.cause).toBe('disk on fire');
      expect(error.name).toBe('StoreSnapshotError');
      expect(error.message).toContain('/snap: disk on fire. Refusing');
    });

    test('removes a partial snapshot with force and does not log success', () => {
      failOnVacuum(new Error('boom'));
      const rmSync = vi.spyOn(fs, 'rmSync');
      expect(() =>
        prepareDatabaseForMigration(db, databasePath, {
          now: () => new Date('2026-10-22T15:30:45.123Z'),
        }),
      ).toThrow(StoreSnapshotError);
      expect(rmSync).toHaveBeenCalledWith(
        `${databasePath}.pre-migration-v${olderVersion}-20261022T153045123Z`,
        { force: true },
      );
      expect(logMock.info).not.toHaveBeenCalled();
    });
  });

  test('the timestamp has no separators and the snapshot is owner-only', () => {
    const snapshotPath = prepareDatabaseForMigration(db, databasePath, {
      now: () => new Date('2026-01-02T03:04:05.006Z'),
    }) as string;
    expect(snapshotPath.endsWith('-20260102T030405006Z')).toBe(true);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);
    expect(strayLogMock.info).not.toHaveBeenCalled();
    expect(logMock.info).toHaveBeenCalledWith(
      `Wrote pre-migration store snapshot ${snapshotPath} (schema version ${olderVersion})`,
    );
  });
});
