/**
 * Mutation-testing pins for the agent key registry: rotation ownership checks, the
 * authorized_keys loader (line parsing, key type, length, file handling) and the log
 * records an operator audits.
 */
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as agentKeys from './agent-keys.js';
import type { Database } from './db/driver.js';

const { mockLogWarn, mockLogInfo, mockLogDebug, childArgs } = vi.hoisted(() => ({
  mockLogWarn: vi.fn(),
  mockLogInfo: vi.fn(),
  mockLogDebug: vi.fn(),
  childArgs: [] as unknown[],
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn((bindings: unknown) => {
      childArgs.push(bindings);
      return { info: mockLogInfo, warn: mockLogWarn, debug: mockLogDebug };
    }),
  },
}));

const loggerBindingsAtImport = childArgs.filter(
  (bindings) => (bindings as { component?: string }).component === 'store.agent-keys',
);

function rawPublicKey(): Buffer {
  return generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .subarray(-32);
}

function bindName(database: Database, agentName: string, keyId: string): void {
  database
    .prepare('INSERT INTO name_bindings (agent_name, key_id, last_seen_at) VALUES (?, ?, ?)')
    .run(agentName, keyId, Date.now());
}

/** An active key bound to `agentName`, the precondition for staging a rotation. */
function ownedKey(database: Database, agentName = 'production') {
  const owner = agentKeys.addKey(rawPublicKey(), agentName);
  bindName(database, agentName, owner.keyId);
  return owner;
}

let db: Database;
let dir: string;

beforeEach(() => {
  vi.clearAllMocks();
  db = createMigratedMemoryDatabase();
  agentKeys.createCollections(db);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-agent-keys-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeKeysFile(lines: string[], separator = '\n', mode = 0o600): string {
  const file = path.join(dir, 'authorized_keys');
  fs.writeFileSync(file, lines.join(separator), { mode });
  fs.chmodSync(file, mode);
  return file;
}

describe('log records', () => {
  test('the store logs under its own component', () => {
    expect(loggerBindingsAtImport).toEqual([{ component: 'store.agent-keys' }]);
  });

  test('adding and revoking a key log the key id for the audit trail', () => {
    const record = agentKeys.addKey(rawPublicKey(), 'ops-laptop');
    expect(mockLogInfo).toHaveBeenCalledWith(
      { keyId: record.keyId, label: 'ops-laptop' },
      'Added agent key',
    );

    expect(agentKeys.revokeKey(record.keyId)).toBe(true);
    expect(mockLogInfo).toHaveBeenCalledWith({ keyId: record.keyId }, 'Revoked agent key');
  });
});

describe('AgentKeyConflictError', () => {
  test('is named so callers and logs can recognise it', () => {
    const error = new agentKeys.AgentKeyConflictError('nope');

    expect(error.name).toBe('AgentKeyConflictError');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('nope');
  });
});

describe('rotation ownership', () => {
  test('without a database there is never a pending rotation', () => {
    agentKeys.createCollections(undefined as unknown as Database);

    expect(agentKeys.getPendingRotation('abcd', 'production')).toBeNull();
  });

  test('without a database the ownership check fails as a conflict, not a crash', () => {
    agentKeys.createCollections(undefined as unknown as Database);

    expect(() => agentKeys.assertExclusiveRotationOwner('abcd', 'production')).toThrow(
      agentKeys.AgentKeyConflictError,
    );
  });

  test('an unknown parent key is a conflict', () => {
    expect(() => agentKeys.assertExclusiveRotationOwner('0123456789abcdef', 'production')).toThrow(
      agentKeys.AgentKeyConflictError,
    );
    expect(() => agentKeys.assertExclusiveRotationOwner('0123456789abcdef', 'production')).toThrow(
      'Key rotation requires an exclusive active key for this agent name',
    );
  });

  test('a pending replacement cannot itself be rotated even when it is bound to the agent', () => {
    const owner = ownedKey(db);
    const replacement = agentKeys.addRotationKey(owner.keyId, 'production', rawPublicKey());
    bindName(db, 'other-agent', replacement.keyId);

    expect(() => agentKeys.assertExclusiveRotationOwner(replacement.keyId, 'other-agent')).toThrow(
      agentKeys.AgentKeyConflictError,
    );
  });

  test('a key bound to two agents, or to a different agent, is not exclusive', () => {
    const owner = ownedKey(db);
    bindName(db, 'second', owner.keyId);
    expect(() => agentKeys.assertExclusiveRotationOwner(owner.keyId, 'production')).toThrow(
      agentKeys.AgentKeyConflictError,
    );

    const lone = ownedKey(db, 'solo');
    expect(() => agentKeys.assertExclusiveRotationOwner(lone.keyId, 'someone-else')).toThrow(
      agentKeys.AgentKeyConflictError,
    );
    expect(() => agentKeys.assertExclusiveRotationOwner(lone.keyId, 'solo')).not.toThrow();
  });

  test('a staged replacement is labelled with the agent it will take over', () => {
    const owner = ownedKey(db);

    const staged = agentKeys.addRotationKey(owner.keyId, 'production', rawPublicKey());

    expect(staged.label).toBe('rotation:production');
    expect(agentKeys.getKey(staged.keyId)?.label).toBe('rotation:production');
  });

  test('confirming an unknown or revoked replacement is a conflict with its own message', () => {
    expect(() => agentKeys.confirmRotationKey('0123456789abcdef', 'production')).toThrow(
      agentKeys.AgentKeyConflictError,
    );
    expect(() => agentKeys.confirmRotationKey('0123456789abcdef', 'production')).toThrow(
      'Replacement key is not active',
    );

    const owner = ownedKey(db);
    const staged = agentKeys.addRotationKey(owner.keyId, 'production', rawPublicKey());
    agentKeys.revokeKey(staged.keyId);
    expect(() => agentKeys.confirmRotationKey(staged.keyId, 'production')).toThrow(
      'Replacement key is not active',
    );
  });

  test('confirming a rotation logs the retired and promoted key ids', () => {
    const owner = ownedKey(db);
    const staged = agentKeys.addRotationKey(owner.keyId, 'production', rawPublicKey());

    expect(agentKeys.confirmRotationKey(staged.keyId, 'production')).toBe(owner.keyId);

    expect(mockLogInfo).toHaveBeenCalledWith(
      { parentId: owner.keyId, keyId: staged.keyId, agentName: 'production' },
      'Confirmed agent key rotation',
    );
  });
});

describe('loadAuthorizedKeysFile', () => {
  const b64 = (key: Buffer) => key.toString('base64');

  test('opens the file read-only and always closes the descriptor', () => {
    const file = writeKeysFile([`ed25519 ${b64(rawPublicKey())} laptop`]);
    const openSpy = vi.spyOn(fs, 'openSync');
    const closeSpy = vi.spyOn(fs, 'closeSync');

    agentKeys.loadAuthorizedKeysFile(file);

    expect(openSpy).toHaveBeenCalledWith(file, 'r');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  test('closes the descriptor when the world-readable check rejects the file', () => {
    const file = writeKeysFile([`ed25519 ${b64(rawPublicKey())}`], '\n', 0o644);
    const closeSpy = vi.spyOn(fs, 'closeSync');

    expect(() => agentKeys.loadAuthorizedKeysFile(file)).toThrow(/world-readable/);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(agentKeys.listKeys()).toEqual([]);
  });

  test('skips blank lines and comments, tolerates indentation, CRLF and repeated spaces', () => {
    const first = rawPublicKey();
    const second = rawPublicKey();
    const third = rawPublicKey();
    const file = writeKeysFile(
      [
        '',
        '   ',
        '# whole line comment',
        '   # indented comment',
        `  ed25519 ${b64(first)} indented key`,
        `ed25519    ${b64(second)}     spaced   out`,
        `ed25519 ${b64(third)}`,
        '',
      ],
      '\r\n',
    );

    agentKeys.loadAuthorizedKeysFile(file);

    const byId = new Map(agentKeys.listKeys().map((key) => [key.pubkey, key.label]));
    expect(byId.get(b64(first))).toBe('indented key');
    expect(byId.get(b64(second))).toBe('spaced out');
    expect(byId.get(b64(third))).toBe('imported');
    expect(byId.size).toBe(3);
    expect(mockLogWarn).not.toHaveBeenCalled();
    expect(mockLogInfo).toHaveBeenCalledWith(`Loaded 3 key(s) from ${file}`);
  });

  test('never loads a key whose type is not ed25519', () => {
    const key = rawPublicKey();
    const file = writeKeysFile([`ssh-rsa ${b64(key)} not-allowed`]);

    agentKeys.loadAuthorizedKeysFile(file);

    expect(agentKeys.listKeys()).toEqual([]);
    expect(mockLogWarn).toHaveBeenCalledWith(
      { line: `ssh-rsa ${b64(key)} not-allowed` },
      'Skipping unrecognized line in authorized_keys',
    );
  });

  test('skips a line with no key material and truncates the logged line to 80 characters', () => {
    const wideLine = `rsa ${'y'.repeat(120)}`;
    const file = writeKeysFile(['ed25519', wideLine]);

    agentKeys.loadAuthorizedKeysFile(file);

    expect(agentKeys.listKeys()).toEqual([]);
    expect(mockLogWarn).toHaveBeenCalledWith(
      { line: 'ed25519' },
      'Skipping unrecognized line in authorized_keys',
    );
    expect(mockLogWarn).toHaveBeenCalledWith(
      { line: wideLine.substring(0, 80) },
      'Skipping unrecognized line in authorized_keys',
    );
    expect(mockLogInfo).toHaveBeenCalledWith(`Loaded 0 key(s) from ${file}`);
  });

  test('skips a key that is not 32 bytes and says how long it was', () => {
    const file = writeKeysFile([`ed25519 ${Buffer.alloc(16, 1).toString('base64')} short`]);

    agentKeys.loadAuthorizedKeysFile(file);

    expect(agentKeys.listKeys()).toEqual([]);
    expect(mockLogWarn).toHaveBeenCalledWith(
      'Skipping key with wrong length (16 bytes, expected 32)',
    );
  });

  test('skips an entry whose base64 cannot be decoded and logs the first 44 characters', () => {
    const wide = Buffer.alloc(64, 2).toString('base64');
    const realFrom = Buffer.from.bind(Buffer) as (...args: unknown[]) => Buffer;
    vi.spyOn(Buffer, 'from').mockImplementation(((...args: unknown[]) => {
      if (args[0] === wide && args[1] === 'base64') {
        throw new Error('bad base64');
      }
      return realFrom(...args);
    }) as typeof Buffer.from);
    const file = writeKeysFile([`ed25519 ${wide} broken`]);

    agentKeys.loadAuthorizedKeysFile(file);

    expect(agentKeys.listKeys()).toEqual([]);
    expect(mockLogWarn).toHaveBeenCalledWith(
      { key: wide.substring(0, 44) },
      'Skipping invalid base64 in authorized_keys',
    );
  });

  test('an already active key is left alone and a revoked one is never re-authorized', () => {
    const active = rawPublicKey();
    const revoked = rawPublicKey();
    const activeRecord = agentKeys.addKey(active, 'original');
    const revokedRecord = agentKeys.addKey(revoked, 'gone');
    agentKeys.revokeKey(revokedRecord.keyId);
    const file = writeKeysFile([`ed25519 ${b64(active)} renamed`, `ed25519 ${b64(revoked)} back`]);

    agentKeys.loadAuthorizedKeysFile(file);

    expect(mockLogDebug).toHaveBeenCalledWith(`Key ${activeRecord.keyId} already active, skipping`);
    expect(mockLogWarn).toHaveBeenCalledWith(
      { keyId: revokedRecord.keyId },
      expect.stringContaining('Revoked key found in authorized_keys file'),
    );
    expect(agentKeys.getKey(activeRecord.keyId)?.label).toBe('original');
    expect(agentKeys.getKey(revokedRecord.keyId)).toBeNull();
    expect(mockLogInfo).toHaveBeenCalledWith(`Loaded 0 key(s) from ${file}`);
  });

  test('without a database every key fails to add but the load itself does not crash', () => {
    agentKeys.createCollections(undefined as unknown as Database);
    const file = writeKeysFile([`ed25519 ${b64(rawPublicKey())} orphan`]);

    expect(() => agentKeys.loadAuthorizedKeysFile(file)).not.toThrow();

    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('not initialized') }),
      'Failed to add key',
    );
    expect(mockLogInfo).toHaveBeenCalledWith(`Loaded 0 key(s) from ${file}`);
  });
});
