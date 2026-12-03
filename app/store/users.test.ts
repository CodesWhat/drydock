import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import * as users from './users.js';

vi.mock('../log/index.js', () => ({
  default: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })) },
}));

let db: Database;

function make(username = 'alice', role: users.UserRole = 'viewer') {
  return users.createUser({ username, passwordHash: `hash-of-${username}`, role });
}

beforeEach(() => {
  db = createMigratedMemoryDatabase();
  users.createCollections(db);
});

afterEach(() => {
  db.close();
});

describe('before the store is wired', () => {
  test('reads are empty and writes refuse', async () => {
    vi.resetModules();
    const unwired = await import('./users.js');
    expect(unwired.listUsers()).toEqual([]);
    expect(unwired.hasUsers()).toBe(false);
    expect(unwired.hasEnabledUsers()).toBe(false);
    expect(unwired.countEnabledAdmins()).toBe(0);
    expect(unwired.getUserCredentialByUsername('a')).toBeUndefined();
    expect(() => unwired.getUserById('a')).toThrow('not initialized');
    expect(() => unwired.createUser({ username: 'a', passwordHash: 'h', role: 'admin' })).toThrow(
      'not initialized',
    );
  });
});

describe('users store failures', () => {
  test('an insert error that is not a constraint violation is rethrown as is', () => {
    const realPrepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO users')) {
        throw new Error('disk I/O error');
      }
      return realPrepare(sql);
    }) as never);
    try {
      expect(() => make('alice')).toThrow('disk I/O error');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('users store', () => {
  test('creates and reads back a user without the hash', () => {
    const user = make('Alice', 'operator');
    expect(user).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      username: 'Alice',
      role: 'operator',
      disabled: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(users.getUserById(user.id))).not.toContain('hash-of');
    expect(users.getUserByUsername('Alice')).toEqual(user);
    expect(users.getUserByUsername('alice')).toBeUndefined();
    expect(users.listUsers()).toEqual([user]);
  });

  test('the credential read carries the hash', () => {
    make('alice');
    expect(users.getUserCredentialByUsername('alice')?.passwordHash).toBe('hash-of-alice');
    expect(users.getUserCredentialByUsername('nobody')).toBeUndefined();
  });

  test('usernames are unique case-insensitively', () => {
    make('Alice');
    expect(() => make('ALICE')).toThrow(users.UserConflictError);
  });

  test('validates usernames and roles', () => {
    expect(() => make('')).toThrow(users.UserValidationError);
    expect(() => make('a'.repeat(65))).toThrow(users.UserValidationError);
    expect(() => make('has space')).toThrow(users.UserValidationError);
    expect(() => make('x'.repeat(64))).not.toThrow();
    expect(() => make('ok.name_1@host-2', 'viewer')).not.toThrow();
    expect(() =>
      users.createUser({ username: 'r', passwordHash: 'h', role: 'root' as users.UserRole }),
    ).toThrow(users.UserValidationError);
    expect(() => users.validateUsername(5)).toThrow(users.UserValidationError);
  });

  test('updates role, disabled and hash, and stamps updatedAt', () => {
    const user = make('alice');
    const later = new Date(Date.parse(user.createdAt) + 5000);
    const updated = users.updateUser(user.id, {
      role: 'admin',
      disabled: true,
      passwordHash: 'new-hash',
      now: later,
    });
    expect(updated).toMatchObject({
      role: 'admin',
      disabled: true,
      updatedAt: later.toISOString(),
    });
    expect(users.getUserCredentialByUsername('alice')?.passwordHash).toBe('new-hash');
    expect(users.updateUser(user.id, { disabled: false })?.disabled).toBe(false);
    expect(users.updateUser('missing', { role: 'admin' })).toBeUndefined();
    expect(() => users.updateUser(user.id, { role: 'root' as users.UserRole })).toThrow(
      users.UserValidationError,
    );
  });

  test('deletes a user', () => {
    const user = make('alice');
    expect(users.deleteUser(user.id)).toBe(true);
    expect(users.deleteUser(user.id)).toBe(false);
    expect(users.listUsers()).toEqual([]);
  });

  test('counts enabled admins, optionally excluding one', () => {
    const a = make('a', 'admin');
    make('b', 'admin');
    make('c', 'viewer');
    const d = make('d', 'admin');
    users.updateUser(d.id, { disabled: true });
    expect(users.countEnabledAdmins()).toBe(2);
    expect(users.countEnabledAdmins(a.id)).toBe(1);
  });

  test('hasUsers and hasEnabledUsers', () => {
    expect(users.hasUsers()).toBe(false);
    const u = make('a');
    expect(users.hasUsers()).toBe(true);
    expect(users.hasEnabledUsers()).toBe(true);
    users.updateUser(u.id, { disabled: true });
    expect(users.hasUsers()).toBe(true);
    expect(users.hasEnabledUsers()).toBe(false);
  });
});
