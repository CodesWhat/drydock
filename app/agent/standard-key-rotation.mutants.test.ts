import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type KeyRotationStatus,
  type RotationRequest,
  StandardKeyRotation,
} from './standard-key-rotation.js';

const AGENT = 'remote/production';
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-key-rotation-mut-'));
  directories.push(directory);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const bootstrap = {
    keyId: createHash('sha256').update(pub).digest('hex').slice(0, 16),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
  const file = path.join(
    directory,
    `${createHash('sha256').update(`${AGENT}\n${bootstrap.keyId}`).digest('hex')}.json`,
  );
  return {
    directory,
    bootstrap,
    file,
    create: () => new StandardKeyRotation(directory, AGENT, bootstrap),
  };
}

function validState(f: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    rootKeyId: f.bootstrap.keyId,
    currentPem: f.bootstrap.privatePem,
    ...extra,
  });
}

function statusOf(f: ReturnType<typeof fixture>, current: string, pending?: string) {
  return {
    root_key_id: f.bootstrap.keyId,
    current_key_id: current,
    ...(pending ? { pending_key_id: pending } : {}),
  } as KeyRotationStatus;
}

describe('managed credential file acceptance', () => {
  test('accepts a private file of exactly 64 KiB and rejects one byte more', () => {
    const f = fixture();
    const base = validState(f, { pad: '' });
    const padding = 65536 - Buffer.byteLength(base);
    const exact = validState(f, { pad: 'x'.repeat(padding) });
    expect(Buffer.byteLength(exact)).toBe(65536);
    fs.writeFileSync(f.file, exact, { mode: 0o600 });
    expect(f.create().identity.keyId).toBe(f.bootstrap.keyId);

    const over = validState(f, { pad: 'x'.repeat(padding + 1) });
    expect(Buffer.byteLength(over)).toBe(65537);
    fs.writeFileSync(f.file, over, { mode: 0o600 });
    expect(f.create).toThrow(
      'Managed signing credentials require a regular private file of at most 64 KiB',
    );
  });

  test.each([0o640, 0o604, 0o660, 0o606, 0o620, 0o602, 0o610, 0o601, 0o670, 0o607])(
    'rejects a file with group or other access bits (%o)',
    (mode) => {
      const f = fixture();
      fs.writeFileSync(f.file, validState(f), { mode: 0o600 });
      fs.chmodSync(f.file, mode);
      expect(f.create).toThrow('regular private file');
    },
  );

  test('accepts a 0400 read-only owner file', () => {
    const f = fixture();
    fs.writeFileSync(f.file, validState(f), { mode: 0o600 });
    fs.chmodSync(f.file, 0o400);
    expect(f.create().identity.keyId).toBe(f.bootstrap.keyId);
  });

  test('rejects a managed path that is not a regular file', () => {
    const f = fixture();
    fs.mkdirSync(f.file, { mode: 0o700 });
    expect(f.create).toThrow('regular private file');
  });

  test('rejects state that is invalid JSON with the state error, not a raw parse error', () => {
    const f = fixture();
    fs.writeFileSync(f.file, '{nope', { mode: 0o600 });
    expect(f.create).toThrow(/^Invalid managed signing credential state$/);
  });

  test('requires a 0700 directory', () => {
    const f = fixture();
    fs.chmodSync(f.directory, 0o755);
    expect(f.create).toThrow('Managed signing credential directory requires mode 0700');
  });
});

describe('descriptor hygiene', () => {
  function trackDescriptors() {
    const opened: number[] = [];
    const closed: number[] = [];
    const open = vi.spyOn(fs, 'openSync');
    const close = vi.spyOn(fs, 'closeSync');
    return {
      opened,
      closed,
      collect() {
        for (const call of open.mock.results) {
          if (call.type === 'return') opened.push(call.value as number);
        }
        for (const call of close.mock.calls) closed.push(call[0] as number);
        return { opened: [...opened].sort(), closed: [...closed].sort() };
      },
    };
  }

  test('reading an existing state closes the file and the directory descriptors', () => {
    const f = fixture();
    fs.writeFileSync(f.file, validState(f), { mode: 0o600 });
    const tracker = trackDescriptors();
    f.create();
    const { opened, closed } = tracker.collect();
    expect(opened).toHaveLength(2);
    expect(closed).toEqual(opened);
  });

  test('a rejected file still closes its descriptor', () => {
    const f = fixture();
    fs.writeFileSync(f.file, validState(f), { mode: 0o600 });
    fs.chmodSync(f.file, 0o644);
    const tracker = trackDescriptors();
    expect(f.create).toThrow('regular private file');
    const { opened, closed } = tracker.collect();
    expect(opened).toHaveLength(1);
    expect(closed).toEqual(opened);
  });

  test('writing a state closes every descriptor it opened', async () => {
    const f = fixture();
    const manager = f.create();
    const tracker = trackDescriptors();
    const request: RotationRequest = async () => {
      throw new Error('stop after the replacement is staged');
    };
    await expect(manager.rotate(request)).rejects.toThrow('stop after');
    const { opened, closed } = tracker.collect();
    expect(opened.length).toBeGreaterThanOrEqual(2);
    expect(closed).toEqual(opened);
  });
});

describe('status', () => {
  test('reports the pending key id once a replacement is staged', async () => {
    const f = fixture();
    const manager = f.create();
    expect(manager.status()).toEqual({
      root_key_id: f.bootstrap.keyId,
      current_key_id: f.bootstrap.keyId,
    });
    expect('pending_key_id' in manager.status()).toBe(false);
    await expect(
      manager.rotate(async () => {
        throw new Error('offline');
      }),
    ).rejects.toThrow('offline');
    const status = manager.status();
    expect(status.root_key_id).toBe(f.bootstrap.keyId);
    expect(status.current_key_id).toBe(f.bootstrap.keyId);
    expect(status.pending_key_id).toMatch(/^[0-9a-f]{16}$/);
    expect(status.pending_key_id).not.toBe(f.bootstrap.keyId);
  });
});

describe('rotation error handling', () => {
  test('a non-401 failure on the first status call is rethrown without trying the pending key', async () => {
    const f = fixture();
    const manager = f.create();
    const calls: string[] = [];
    const failure = Object.assign(new Error('agent exploded'), { status: 500 });
    const request: RotationRequest = async (identity, action) => {
      calls.push(`${action}:${identity.keyId}`);
      throw failure;
    };
    await expect(manager.rotate(request)).rejects.toBe(failure);
    expect(calls).toEqual([`status:${f.bootstrap.keyId}`]);
    expect(manager.identity.keyId).toBe(f.bootstrap.keyId);
  });

  test('an error without a status is rethrown too', async () => {
    const f = fixture();
    const manager = f.create();
    const request: RotationRequest = async () => {
      throw new Error('network down');
    };
    await expect(manager.rotate(request)).rejects.toThrow('network down');
    expect(manager.identity.keyId).toBe(f.bootstrap.keyId);
  });

  test('a 401 for the current key falls back to the pending key and promotes it', async () => {
    const f = fixture();
    const manager = f.create();
    let pendingId = '';
    const request: RotationRequest = async (identity, action) => {
      if (action === 'status' && identity.keyId === f.bootstrap.keyId) {
        throw Object.assign(new Error('unauthorized'), { status: 401 });
      }
      pendingId = identity.keyId;
      return statusOf(f, identity.keyId);
    };
    const result = await manager.rotate(request);
    expect(result.current_key_id).toBe(pendingId);
    expect(pendingId).not.toBe(f.bootstrap.keyId);
    expect(manager.identity.keyId).toBe(pendingId);
    expect(manager.hasPending).toBe(false);
  });

  test('re-persisting the same state after a half-finished write is accepted', async () => {
    const f = fixture();
    const manager = f.create();
    let pendingId: string | undefined;
    const stage: RotationRequest = async (identity) => {
      pendingId = manager.status().pending_key_id;
      if (identity.keyId === f.bootstrap.keyId) {
        throw new Error('stop after the replacement is staged');
      }
      return statusOf(f, f.bootstrap.keyId);
    };
    await expect(manager.rotate(stage)).rejects.toThrow('stop after');
    expect(pendingId).toBeDefined();

    // The abort's final write renames the file but the directory sync fails, so the file holds
    // the new state while the in-memory copy is still the old one.
    const realFsync = fs.fsyncSync.bind(fs);
    let directorySyncs = 0;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      // The first directory sync belongs to the read inside persist, the second to the write.
      if (fs.fstatSync(fd).isDirectory() && ++directorySyncs === 2) {
        throw new Error('directory sync failed');
      }
      realFsync(fd);
    });
    const abort: RotationRequest = async () => statusOf(f, f.bootstrap.keyId);
    await expect(manager.abort(abort)).rejects.toThrow('directory sync failed');
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).pendingPem).toBeUndefined();

    // Retrying writes the identical state over the file that already holds it.
    const result = await manager.abort(abort);
    expect(result).toEqual(statusOf(f, f.bootstrap.keyId));
    expect(manager.hasPending).toBe(false);
  });

  test('a file changed by someone else is never overwritten', async () => {
    const f = fixture();
    const manager = f.create();
    fs.writeFileSync(f.file, validState(f, { other: 'writer' }), { mode: 0o600 });
    await expect(manager.rotate(async () => statusOf(f, f.bootstrap.keyId))).rejects.toThrow(
      'Managed signing credentials changed; reconnect before retrying',
    );
    expect(JSON.parse(fs.readFileSync(f.file, 'utf8')).other).toBe('writer');
  });
});
