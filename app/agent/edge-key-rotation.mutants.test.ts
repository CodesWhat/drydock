import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as keys from '../store/agent-keys.js';
import type { Database } from '../store/db/driver.js';
import * as bindings from '../store/name-bindings.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import { EdgeKeyRotationController } from './edge-key-rotation.js';

let db: Database;
beforeEach(() => {
  db = createMigratedMemoryDatabase();
  keys.createCollections(db);
  bindings.createCollections(db);
});
afterEach(() => {
  db.close();
  bindings.clearCollectionForTesting();
});

function pub() {
  return generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .subarray(-32);
}

function fixture() {
  const old = keys.addKey(pub(), 'host');
  bindings.upsertBinding('host', old.keyId, Date.now());
  const next = pub();
  const nextId = createHash('sha256').update(next).digest('hex').slice(0, 16);
  const reconnect = vi.fn();
  return { old, next, nextId, reconnect };
}

function build(f: ReturnType<typeof fixture>, request: (...a: any[]) => Promise<unknown>) {
  return new EdgeKeyRotationController('host', f.old.keyId, request as any, f.reconnect);
}

const REQUEST_FAILED = 'Agent key rotation request failed';
const INVALID_RESPONSE = 'Invalid agent key rotation response';

test.each([
  ['null response', null],
  ['missing statusCode', { body: { current_key_id: 'x' } }],
  ['string statusCode', { statusCode: '200', body: { current_key_id: 'x' } }],
  ['statusCode below 200', { statusCode: 199, body: { current_key_id: 'x' } }],
  ['statusCode 300', { statusCode: 300, body: { current_key_id: 'x' } }],
  ['statusCode 500', { statusCode: 500, body: { current_key_id: 'x' } }],
])('rejects a failed peer response with the request-failed error: %s', async (_n, response) => {
  const f = fixture();
  await expect(build(f, async () => response).rotate('rotate')).rejects.toThrow(
    new Error(REQUEST_FAILED),
  );
});

test('accepts status 200 and 299 as success', async () => {
  for (const statusCode of [200, 299]) {
    const f = fixture();
    const controller = build(f, async () => ({
      statusCode,
      body: { current_key_id: f.old.keyId },
    }));
    // prepare succeeds at the transport level, then fails on missing key material
    await expect(controller.rotate('rotate')).rejects.toThrow(
      'Agent replacement identity did not match the current connection',
    );
  }
});

test.each([
  ['null body', { statusCode: 200, body: null }],
  ['undefined body', { statusCode: 200 }],
  ['string body', { statusCode: 200, body: 'text' }],
  ['array body', { statusCode: 200, body: [] }],
  [
    'array body carrying the field',
    { statusCode: 200, body: Object.assign([], { current_key_id: 'a' }) },
  ],
  ['missing current_key_id', { statusCode: 200, body: {} }],
  ['numeric current_key_id', { statusCode: 200, body: { current_key_id: 1 } }],
])('rejects an invalid body with the invalid-response error: %s', async (_n, response) => {
  const f = fixture();
  await expect(build(f, async () => response).rotate('rotate')).rejects.toThrow(
    new Error(INVALID_RESPONSE),
  );
});

test('decodes a base64 body when bodyBase64 is present and prefers it over body', async () => {
  const f = fixture();
  const payload = Buffer.from(JSON.stringify({ current_key_id: f.old.keyId })).toString('base64');
  const controller = build(f, async () => ({
    statusCode: 200,
    bodyBase64: payload,
    body: { current_key_id: 'ignored' },
  }));
  await expect(controller.rotate('rotate')).rejects.toThrow(
    'Agent replacement identity did not match the current connection',
  );
});

test('a mismatched current key id on prepare is refused with the identity error', async () => {
  const f = fixture();
  const controller = build(f, async () => ({
    statusCode: 200,
    body: {
      current_key_id: 'someone-else',
      pending_key_id: f.nextId,
      pending_public_key: f.next.toString('base64'),
    },
  }));
  await expect(controller.rotate('rotate')).rejects.toThrow(
    new Error('Agent replacement identity did not match the current connection'),
  );
  expect(keys.getPendingRotation(f.old.keyId, 'host')).toBeNull();
});

test('a missing pending public key on prepare is refused with the identity error', async () => {
  const f = fixture();
  const controller = build(f, async () => ({
    statusCode: 200,
    body: { current_key_id: f.old.keyId, pending_key_id: f.nextId },
  }));
  await expect(controller.rotate('rotate')).rejects.toThrow(
    new Error('Agent replacement identity did not match the current connection'),
  );
});

test.each(['length', 'encoding', 'id'])(
  'replacement material fault %s is refused with the key-id error',
  async (fault) => {
    const f = fixture();
    let publicKey = f.next.toString('base64');
    let pendingId = f.nextId;
    if (fault === 'length') {
      const short = Buffer.alloc(31, 7);
      publicKey = short.toString('base64');
      pendingId = createHash('sha256').update(short).digest('hex').slice(0, 16);
    }
    if (fault === 'encoding') publicKey += '\n';
    if (fault === 'id') pendingId = '0000000000000000';
    const controller = build(f, async () => ({
      statusCode: 200,
      body: {
        current_key_id: f.old.keyId,
        pending_key_id: pendingId,
        pending_public_key: publicKey,
      },
    }));
    await expect(controller.rotate('rotate')).rejects.toThrow(
      new Error('Agent replacement key ID does not match its public key'),
    );
    expect(keys.getPendingRotation(f.old.keyId, 'host')).toBeNull();
  },
);

test('a 32 byte key whose id matches passes validation', async () => {
  const f = fixture();
  const request = vi.fn(async (_m: string, target: string, body: unknown) => ({
    statusCode: 200,
    body: {
      current_key_id: f.old.keyId,
      pending_key_id: f.nextId,
      pending_public_key: f.next.toString('base64'),
      activation_pending:
        target.endsWith('/activate') && (body as { key_id?: string }).key_id === f.nextId,
    },
  }));
  await expect(build(f, request).rotate('rotate')).resolves.toMatchObject({
    phase: 'awaiting-reconnect',
  });
  expect(request).toHaveBeenNthCalledWith(1, 'POST', '/_portwing/auth/rotation/edge/prepare', {});
  expect(request).toHaveBeenNthCalledWith(2, 'POST', '/_portwing/auth/rotation/edge/activate', {
    key_id: f.nextId,
  });
});

test.each(['current', 'pending', 'activation'])(
  'activation acknowledgement fault %s throws the acknowledge error',
  async (fault) => {
    const f = fixture();
    const controller = build(f, async (_m: string, target: string) => ({
      statusCode: 200,
      body: {
        current_key_id: target.endsWith('/activate') && fault === 'current' ? 'wrong' : f.old.keyId,
        pending_key_id: target.endsWith('/activate') && fault === 'pending' ? 'wrong' : f.nextId,
        pending_public_key: f.next.toString('base64'),
        activation_pending: target.endsWith('/activate') && fault !== 'activation',
      },
    }));
    await expect(controller.rotate('rotate')).rejects.toThrow(
      new Error('Agent did not acknowledge replacement activation'),
    );
    expect(f.reconnect).not.toHaveBeenCalled();
  },
);

test('abort posts to the abort path with an empty body and reports aborted', async () => {
  const f = fixture();
  keys.addRotationKey(f.old.keyId, 'host', f.next);
  const request = vi.fn(async () => ({
    statusCode: 200,
    body: { current_key_id: f.old.keyId },
  }));
  const result = await build(f, request).rotate('abort');
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('POST', '/_portwing/auth/rotation/edge/abort', {});
  expect(result).toEqual({
    enabled: true,
    current_key_id: f.old.keyId,
    phase: 'aborted',
  });
});

test.each([
  ['current', { current_key_id: 'wrong' }],
  ['pending', { current_key_id: 'same', pending_key_id: 'still-here' }],
])('abort refuses an unconfirmed cancellation: %s', async (_n, extra) => {
  const f = fixture();
  keys.addRotationKey(f.old.keyId, 'host', f.next);
  const body = { ...extra } as Record<string, string>;
  if (body.current_key_id === 'same') body.current_key_id = f.old.keyId;
  const controller = build(f, async () => ({ statusCode: 200, body }));
  await expect(controller.rotate('abort')).rejects.toThrow(
    new Error('Agent did not acknowledge key rotation cancellation'),
  );
  expect(keys.getPendingRotation(f.old.keyId, 'host')).not.toBeNull();
});

test('a different action while one is running is rejected, the same action shares the promise', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async (_m: string, target: string) => {
    await gate;
    return {
      statusCode: 200,
      body: { current_key_id: f.old.keyId, ...(target.endsWith('/abort') ? {} : {}) },
    };
  });
  const controller = build(f, request);
  const first = controller.rotate('abort');
  const same = controller.rotate('abort');
  expect(same).toBe(first);
  await expect(controller.rotate('rotate')).rejects.toThrow(
    new Error('A different key rotation operation is already running'),
  );
  release();
  await first;
});

test('the in-flight slot is cleared after completion so a different action can run', async () => {
  const f = fixture();
  const request = vi.fn(async () => ({ statusCode: 200, body: { current_key_id: f.old.keyId } }));
  const controller = build(f, request);
  await controller.rotate('abort');
  // a second abort must start a new operation (a new request), not reuse the finished promise
  await controller.rotate('abort');
  expect(request).toHaveBeenCalledTimes(2);
  // a different action must not be rejected as "already running"
  await expect(controller.rotate('rotate')).rejects.toThrow(
    'Agent replacement identity did not match the current connection',
  );
});

test('the in-flight slot is cleared after a failure too', async () => {
  const f = fixture();
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('boom'))
    .mockResolvedValue({ statusCode: 200, body: { current_key_id: f.old.keyId } });
  const controller = build(f, request);
  await expect(controller.rotate('abort')).rejects.toThrow('boom');
  await expect(controller.rotate('abort')).resolves.toMatchObject({ phase: 'aborted' });
  expect(request).toHaveBeenCalledTimes(2);
});

test('status reports idle with no pending key and pending with one', () => {
  const f = fixture();
  const controller = build(f, async () => null);
  expect(controller.status()).toEqual({
    enabled: true,
    current_key_id: f.old.keyId,
    phase: 'idle',
  });
  keys.addRotationKey(f.old.keyId, 'host', f.next);
  expect(controller.status()).toEqual({
    enabled: true,
    current_key_id: f.old.keyId,
    pending_key_id: f.nextId,
    phase: 'pending',
  });
});
