/**
 * Mutation-testing pins for the SQLite driver: the opened connection's options, the pragma
 * values and their validation, the result-code table, the transaction SQL and the open-error
 * diagnostics an operator reads.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  createTemporaryStoreDirectory,
  removeTemporaryStoreDirectory,
} from '../../test/sqlite-db.js';
import {
  applyJournalMode,
  applyOpenPragmas,
  type Database,
  loadSqliteModule,
  MEMORY_DATABASE_LOCATION,
  normalizeSqliteError,
  openDatabase,
  StoreConstraintError,
  StoreError,
} from './driver.js';

const { logMock, childArgs } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  childArgs: [] as unknown[],
}));

vi.mock('../../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      childArgs.push(bindings);
      return logMock;
    },
  },
}));

const loggerBindingsAtImport = [...childArgs];

const nodeSqlite = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (...args: unknown[]) => unknown;
};
const RealDatabaseSync = nodeSqlite.DatabaseSync;

/** Record the constructor arguments while still opening a real connection. */
function spyOnDatabaseSync() {
  const calls: unknown[][] = [];
  class Recording extends RealDatabaseSync {
    constructor(...args: unknown[]) {
      super(...args);
      calls.push(args);
    }
  }
  nodeSqlite.DatabaseSync = Recording;
  return { calls };
}

/** Make the constructor throw a node:sqlite style error. */
function failDatabaseSync(errcode: number, message: string) {
  nodeSqlite.DatabaseSync = class {
    constructor() {
      throw { code: 'ERR_SQLITE_ERROR', errcode, message };
    }
  } as never;
}

const CREATE_TABLE = 'CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER NOT NULL) STRICT';

describe('store/db/driver mutation pins', () => {
  let storeDirectory: string;
  let databasePath: string;
  const openDatabases: Database[] = [];

  function open(location: string, options?: Parameters<typeof openDatabase>[1]): Database {
    const db = openDatabase(location, options);
    openDatabases.push(db);
    return db;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    storeDirectory = createTemporaryStoreDirectory();
    databasePath = path.join(storeDirectory, 'dd.sqlite');
  });

  afterEach(() => {
    nodeSqlite.DatabaseSync = RealDatabaseSync;
    vi.restoreAllMocks();
    while (openDatabases.length > 0) {
      openDatabases.pop()?.close();
    }
    removeTemporaryStoreDirectory(storeDirectory);
  });

  test('logs under the store.db component', () => {
    // The migrations module imported alongside binds the same component.
    expect(loggerBindingsAtImport.length).toBeGreaterThan(0);
    for (const bindings of loggerBindingsAtImport) {
      expect(bindings).toEqual({ component: 'store.db' });
    }
  });

  describe('result codes', () => {
    const CODES: Array<[number, string]> = [
      [1, 'SQLITE_ERROR'],
      [5, 'SQLITE_BUSY'],
      [6, 'SQLITE_LOCKED'],
      [8, 'SQLITE_READONLY'],
      [10, 'SQLITE_IOERR'],
      [11, 'SQLITE_CORRUPT'],
      [14, 'SQLITE_CANTOPEN'],
      [19, 'SQLITE_CONSTRAINT'],
      [21, 'SQLITE_MISUSE'],
      [275, 'SQLITE_CONSTRAINT_CHECK'],
      [531, 'SQLITE_CONSTRAINT_COMMITHOOK'],
      [787, 'SQLITE_CONSTRAINT_FOREIGNKEY'],
      [1043, 'SQLITE_CONSTRAINT_FUNCTION'],
      [1299, 'SQLITE_CONSTRAINT_NOTNULL'],
      [1555, 'SQLITE_CONSTRAINT_PRIMARYKEY'],
      [1811, 'SQLITE_CONSTRAINT_TRIGGER'],
      [2067, 'SQLITE_CONSTRAINT_UNIQUE'],
      [2323, 'SQLITE_CONSTRAINT_VTAB'],
      [2579, 'SQLITE_CONSTRAINT_ROWID'],
      [2835, 'SQLITE_CONSTRAINT_PINNED'],
      [3091, 'SQLITE_CONSTRAINT_DATATYPE'],
    ];

    test.each(CODES)('maps extended result code %i to %s', (errcode, symbolic) => {
      const normalized = normalizeSqliteError({
        code: 'ERR_SQLITE_ERROR',
        errcode,
        message: 'driver message',
      });
      expect(normalized.code).toBe(symbolic);
      expect(normalized.message).toBe('driver message');
      // Only the constraint family becomes a StoreConstraintError.
      expect(normalized instanceof StoreConstraintError).toBe(
        symbolic.startsWith('SQLITE_CONSTRAINT'),
      );
    });

    test('a symbolic code that is not SQLITE_ prefixed does not short-circuit the numeric lookup', () => {
      expect(normalizeSqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 5 }).code).toBe(
        'SQLITE_BUSY',
      );
      expect(normalizeSqliteError({ code: 'EACCES' }).code).toBe('STORE_ERROR');
    });

    test('an unmapped number keeps the number, and a missing code is STORE_ERROR', () => {
      expect(normalizeSqliteError({ errcode: 4242 }).code).toBe('SQLITE_UNKNOWN_4242');
      expect(normalizeSqliteError({}).code).toBe('STORE_ERROR');
    });
  });

  describe('error classes', () => {
    test('name themselves and carry the cause from the original error', () => {
      const original = { errcode: 2067, message: 'UNIQUE constraint failed: t.id' };
      const constraint = normalizeSqliteError(original);
      expect(constraint.name).toBe('StoreConstraintError');
      expect(constraint.cause).toBe(original);

      const plain = normalizeSqliteError({ errcode: 5, message: 'busy' });
      expect(plain.name).toBe('StoreError');
      expect(plain).not.toBeInstanceOf(StoreConstraintError);
      expect(plain.cause).toEqual({ errcode: 5, message: 'busy' });
    });

    test('pass a cause through the constructors', () => {
      const cause = new Error('root');
      expect(new StoreError('m', 'C', { cause }).cause).toBe(cause);
      expect(new StoreConstraintError('m', 'C', { cause }).cause).toBe(cause);
      expect(new StoreError('m', 'C').name).toBe('StoreError');
    });

    test('an unavailable node:sqlite names the Node requirement and keeps the cause', () => {
      const failure = new Error('No such built-in module');
      let thrown: unknown;
      try {
        loadSqliteModule(() => {
          throw failure;
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(StoreError);
      expect((thrown as StoreError).code).toBe('STORE_ERROR');
      expect((thrown as StoreError).cause).toBe(failure);
      expect((thrown as StoreError).message).toBe(
        'node:sqlite is unavailable in this runtime. Drydock requires Node 24 or newer, where it is built in and needs no command-line flag.',
      );
    });

    test('asks the loader for node:sqlite by that exact id', () => {
      const load = vi.fn(() => ({}));
      loadSqliteModule(load);
      expect(load).toHaveBeenCalledWith('node:sqlite');
    });
  });

  describe('connection options', () => {
    test('opens the file read-write with extensions off and double-quoted strings off', () => {
      const spy = spyOnDatabaseSync();
      open(databasePath, { busyTimeoutMs: 777 });
      expect(spy.calls).toEqual([
        [
          databasePath,
          {
            open: true,
            readOnly: false,
            timeout: 777,
            allowExtension: false,
            enableForeignKeyConstraints: true,
            enableDoubleQuotedStringLiterals: false,
          },
        ],
      ]);
    });

    test('passes readOnly through and defaults the timeout to five seconds', () => {
      open(databasePath);
      const spy = spyOnDatabaseSync();
      open(databasePath, { readOnly: true });
      expect(spy.calls).toEqual([
        [databasePath, expect.objectContaining({ readOnly: true, timeout: 5000 })],
      ]);
    });

    test('rejects a double-quoted string literal instead of treating it as text', () => {
      const db = open(MEMORY_DATABASE_LOCATION);
      expect(() => db.exec('SELECT "no_such_column"')).toThrow(StoreError);
    });

    test('enforces foreign keys', () => {
      const db = open(MEMORY_DATABASE_LOCATION);
      db.exec('CREATE TABLE p (id TEXT PRIMARY KEY) STRICT');
      db.exec('CREATE TABLE c (pid TEXT REFERENCES p(id)) STRICT');
      expect(() => db.exec("INSERT INTO c (pid) VALUES ('missing')")).toThrow(
        expect.objectContaining({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }),
      );
    });
  });

  describe('pragma values', () => {
    test('a writable file database runs WAL with NORMAL synchronous, foreign keys on and the busy timeout', () => {
      const db = open(databasePath, { busyTimeoutMs: 4321 });
      expect(db.pragma('journal_mode')).toBe('wal');
      expect(db.pragma('synchronous')).toBe(1);
      expect(db.pragma('foreign_keys')).toBe(1);
      expect(db.pragma('busy_timeout')).toBe(4321);
    });

    test('a memory database never probes the journal and reports NORMAL synchronous', () => {
      const db = open(MEMORY_DATABASE_LOCATION);
      expect(db.pragma('synchronous')).toBe(1);
      expect(db.pragma('foreign_keys')).toBe(1);
    });

    test('a read-only connection never probes the journal either', () => {
      open(databasePath);
      const readOnly = open(databasePath, { readOnly: true });
      expect(readOnly.pragma('synchronous')).toBe(1);
      expect(logMock.warn).not.toHaveBeenCalled();
    });

    test('applyOpenPragmas sets each pragma in order with the given values', () => {
      const pragma = vi.fn();
      applyOpenPragmas({ pragma } as unknown as Database, 99, 'truncate');
      expect(pragma.mock.calls).toEqual([
        ['synchronous', 'FULL'],
        ['foreign_keys', 'ON'],
        ['busy_timeout', 99],
      ]);

      pragma.mockClear();
      applyOpenPragmas({ pragma } as unknown as Database, 5, 'wal');
      expect(pragma.mock.calls[0]).toEqual(['synchronous', 'NORMAL']);

      pragma.mockClear();
      applyOpenPragmas({ pragma } as unknown as Database, 5);
      expect(pragma.mock.calls[0]).toEqual(['synchronous', 'NORMAL']);
    });

    test('applyJournalMode asks for WAL, then TRUNCATE, and logs the exact refusal', () => {
      const pragma = vi.fn((_name: string, value?: string) =>
        value === 'WAL' ? 'delete' : 'truncate',
      );
      expect(applyJournalMode({ pragma }, '/mnt/nas/dd.sqlite')).toBe('truncate');
      expect(pragma.mock.calls).toEqual([
        ['journal_mode', 'WAL'],
        ['journal_mode', 'TRUNCATE'],
      ]);
      expect(logMock.warn).toHaveBeenCalledWith(
        'Write-ahead logging was refused for the store database at /mnt/nas/dd.sqlite (journal_mode reported "delete"); continuing on "truncate"',
      );
    });

    test('applyJournalMode keeps a granted WAL without a second pragma or a warning', () => {
      const pragma = vi.fn(() => 'wal');
      expect(applyJournalMode({ pragma }, '/data/dd.sqlite')).toBe('wal');
      expect(pragma).toHaveBeenCalledTimes(1);
      expect(logMock.warn).not.toHaveBeenCalled();
    });
  });

  describe('pragma validation', () => {
    test.each([
      ['uppercase', 'Journal_mode'],
      ['leading digit', '1journal_mode'],
      ['trailing statement', 'journal_mode; DROP TABLE t'],
      ['hyphen', 'journal-mode'],
      ['empty', ''],
    ])('rejects a pragma name with %s', (_label, name) => {
      const db = open(MEMORY_DATABASE_LOCATION);
      expect(() => db.pragma(name)).toThrow(`Invalid pragma name: ${name}`);
    });

    test.each([
      ['leading junk', ';WAL'],
      ['trailing junk', 'WAL;'],
      ['quote', "WAL'"],
      ['space', 'WAL x'],
      ['empty', ''],
    ])('rejects a pragma value with %s', (_label, value) => {
      const db = open(MEMORY_DATABASE_LOCATION);
      expect(() => db.pragma('journal_mode', value)).toThrow(
        `Invalid pragma value for journal_mode: ${value}`,
      );
      expect(() => db.pragma('journal_mode', value)).toThrow(StoreError);
    });

    test('accepts underscores, hyphens and digits in a value, and numeric values', () => {
      const db = open(MEMORY_DATABASE_LOCATION);
      expect(db.pragma('cache_size', -2000)).toBeUndefined();
      expect(db.pragma('cache_size')).toBe(-2000);
      expect(db.pragma('user_version', 7)).toBeUndefined();
      expect(db.pragma('user_version')).toBe(7);
      expect(db.pragma('_x1')).toBeUndefined();
    });

    test('a read pragma and a write pragma use their own SQL', () => {
      const db = open(MEMORY_DATABASE_LOCATION);
      const prepare = vi.spyOn(db, 'prepare');
      db.pragma('user_version', 3);
      db.pragma('user_version');
      // pragma() prepares on the raw handle, so the public prepare is untouched.
      expect(prepare).not.toHaveBeenCalled();
      expect(db.pragma('user_version')).toBe(3);
    });
  });

  describe('transaction SQL', () => {
    test('a top-level transaction begins with the mode in upper case and commits', () => {
      const db = open(databasePath);
      db.exec(CREATE_TABLE);
      const exec = vi.spyOn(db, 'exec');
      db.transaction(() => 1);
      db.transaction(() => 2, 'deferred');
      db.transaction(() => 3, 'exclusive');
      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        'BEGIN IMMEDIATE',
        'COMMIT',
        'BEGIN DEFERRED',
        'COMMIT',
        'BEGIN EXCLUSIVE',
        'COMMIT',
      ]);
    });

    test('a failing top-level transaction rolls back and rethrows the same error', () => {
      const db = open(databasePath);
      const exec = vi.spyOn(db, 'exec');
      const failure = new Error('boom');
      expect(() =>
        db.transaction(() => {
          throw failure;
        }),
      ).toThrow(failure);
      expect(exec.mock.calls.map((call) => call[0])).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK']);
    });

    test('nested transactions use depth-numbered savepoints, released or rolled back, and unwind the depth', () => {
      const db = open(databasePath);
      const exec = vi.spyOn(db, 'exec');
      db.transaction(() => {
        db.transaction(() => {
          db.transaction(() => 'deep');
        });
        expect(() =>
          db.transaction(() => {
            throw new Error('inner');
          }),
        ).toThrow('inner');
      });
      // A transaction after the outer one finished is top-level again.
      db.transaction(() => 'again');
      expect(exec.mock.calls.map((call) => call[0])).toEqual([
        'BEGIN IMMEDIATE',
        'SAVEPOINT dd_savepoint_1',
        'SAVEPOINT dd_savepoint_2',
        'RELEASE dd_savepoint_2',
        'RELEASE dd_savepoint_1',
        'SAVEPOINT dd_savepoint_1',
        'ROLLBACK TO dd_savepoint_1; RELEASE dd_savepoint_1',
        'COMMIT',
        'BEGIN IMMEDIATE',
        'COMMIT',
      ]);
    });

    test('a failed top-level transaction leaves the depth at zero for the next one', () => {
      const db = open(databasePath);
      expect(() =>
        db.transaction(() => {
          throw new Error('first');
        }),
      ).toThrow('first');
      const exec = vi.spyOn(db, 'exec');
      db.transaction(() => 1);
      expect(exec.mock.calls.map((call) => call[0])).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
    });
  });

  describe('close', () => {
    test('closing an open database closes the handle once, and a closed one is not closed again', () => {
      const db = open(databasePath);
      db.exec(CREATE_TABLE);
      const statement = db.prepare('SELECT 1 AS n');
      db.close();
      expect(db.isOpen).toBe(false);
      expect(() => db.close()).not.toThrow();
      // The cache was dropped with the connection: a fresh prepare reaches the closed handle.
      expect(() => db.prepare('SELECT 1 AS n')).toThrow(StoreError);
      expect(statement).toBeDefined();
    });
  });

  describe('open-error diagnostics', () => {
    test('a missing folder gets the exact guidance with the path, the user and the fix', () => {
      const missing = path.join(storeDirectory, 'nope', 'dd.sqlite');
      const directory = path.dirname(missing);
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      let thrown: unknown;
      try {
        openDatabase(missing);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(StoreError);
      expect((thrown as StoreError).name).toBe('StoreError');
      expect((thrown as StoreError).code).toBe('SQLITE_CANTOPEN');
      expect((thrown as StoreError).cause).toBeInstanceOf(StoreError);
      expect((thrown as StoreError).message).toBe(
        `Drydock can't create or open ${missing} as uid ${uid} (gid ${gid}): the folder ${directory} doesn't exist. Create it, or point DD_STORE_PATH at a folder that does.`,
      );
    });

    test('a writable folder with an unopenable file gets the exact writable guidance', () => {
      fs.mkdirSync(databasePath);
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      let thrown: unknown;
      try {
        openDatabase(databasePath);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as StoreError).message).toBe(
        `Drydock can't create or open ${databasePath} as uid ${uid} (gid ${gid}): ${storeDirectory} is writable, so check that ${databasePath} is a regular file and that the volume is mounted read-write.`,
      );
    });

    test('a read-only folder gets the exact not-writable guidance', () => {
      if (process.getuid?.() === 0) {
        return;
      }
      fs.chmodSync(storeDirectory, 0o555);
      let thrown: unknown;
      try {
        openDatabase(databasePath);
      } catch (error) {
        thrown = error;
      } finally {
        fs.chmodSync(storeDirectory, 0o755);
      }
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      expect((thrown as StoreError).message).toBe(
        `Drydock can't create or open ${databasePath} as uid ${uid} (gid ${gid}): ${storeDirectory} is not writable. Make the host folder mounted at ${storeDirectory} writable by that user, e.g. \`chown -R 1000:1000 <host path>\`.`,
      );
    });

    test('a platform with no getgid is described as an unknown user', () => {
      const missing = path.join(storeDirectory, 'nope', 'dd.sqlite');
      vi.spyOn(process, 'getgid').mockReturnValue(undefined as never);
      expect(() => openDatabase(missing)).toThrow(
        `Drydock can't create or open ${missing} as an unknown user: the folder`,
      );
    });

    test.each(['getuid', 'getgid'] as const)(
      'a platform without %s still gets the guidance, for an unknown user',
      (name) => {
        const missing = path.join(storeDirectory, 'nope', 'dd.sqlite');
        const original = process[name];
        Object.defineProperty(process, name, { value: undefined, configurable: true });
        let thrown: unknown;
        try {
          openDatabase(missing);
        } catch (error) {
          thrown = error;
        } finally {
          Object.defineProperty(process, name, { value: original, configurable: true });
        }
        expect(thrown).toBeInstanceOf(StoreError);
        expect((thrown as StoreError).message).toContain(
          `Drydock can't create or open ${missing} as an unknown user: the folder`,
        );
      },
    );

    test('an open failure on a memory location is never rewritten', () => {
      failDatabaseSync(14, 'unable to open database file');
      let thrown: unknown;
      try {
        openDatabase(MEMORY_DATABASE_LOCATION);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(StoreError);
      expect((thrown as StoreError).code).toBe('SQLITE_CANTOPEN');
      expect((thrown as StoreError).message).toBe('unable to open database file');
    });

    test('a non-CANTOPEN open failure on a file path is rethrown as is', () => {
      failDatabaseSync(11, 'database disk image is malformed');
      let thrown: unknown;
      try {
        openDatabase(databasePath);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as StoreError).code).toBe('SQLITE_CORRUPT');
      expect((thrown as StoreError).message).toBe('database disk image is malformed');
    });
  });
});
