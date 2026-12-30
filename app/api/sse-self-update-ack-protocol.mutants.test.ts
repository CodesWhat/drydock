import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  type ActiveSseClient,
  ActiveSseClientRegistry,
  type FlushableResponse,
} from './sse-active-client-registry.js';
import { createSelfUpdateAckProtocol } from './sse-self-update-ack-protocol.js';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function createResponse(withFlush = true): FlushableResponse {
  return {
    write: vi.fn(),
    ...(withFlush ? { flush: vi.fn() } : {}),
    on: vi.fn(),
  } as unknown as FlushableResponse;
}

function createClient(
  response: FlushableResponse,
  token: string,
  clientId = 'client-1',
): ActiveSseClient {
  const tokenHash = sha256(token);
  return {
    clientId,
    clientToken: token,
    clientTokenHash: tokenHash,
    clientTokenHashHex: tokenHash.toString('hex'),
    response,
    connectedAtMs: Date.now(),
  };
}

function createJsonResponse(): Response {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
}

function createProtocol(options: { client?: ActiveSseClient; broadcastFn?: () => void } = {}) {
  const registry = new ActiveSseClientRegistry();
  const clients = new Set<FlushableResponse>();
  if (options.client) {
    registry.add(options.client);
    clients.add(options.client.response);
  }
  const protocol = createSelfUpdateAckProtocol({
    clients,
    activeClientRegistry: registry,
    defaultAckTimeoutMs: 3000,
    ...(options.broadcastFn ? { broadcastFn: options.broadcastFn } : {}),
  });
  return { protocol, registry, clients };
}

function ackRequest(operationId: unknown, body: unknown): Request {
  return { params: { operationId }, body } as unknown as Request;
}

function writtenPayload(response: FlushableResponse): Record<string, unknown> {
  const frame = (response.write as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
  const match = /^event: dd:self-update\ndata: (.*)\n\n$/.exec(frame);
  expect(match).not.toBeNull();
  return JSON.parse((match as RegExpExecArray)[1]);
}

describe('sse-self-update-ack-protocol mutation pins', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('ack timeout parsing', () => {
    test.each([
      ['undefined', undefined],
      ['non-numeric', 'abc'],
      ['zero', 0],
      ['negative', -5],
    ])('falls back to the default timeout for %s', async (_label, ackTimeoutMs) => {
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({
        opId: 'op-timeout',
        requiresAck: false,
        ackTimeoutMs: ackTimeoutMs as unknown as number,
      });

      expect(writtenPayload(response).ackTimeoutMs).toBe(3000);
    });

    test('keeps a positive timeout and truncates it to an integer', async () => {
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({
        opId: 'op-timeout',
        requiresAck: false,
        ackTimeoutMs: '1500.9' as unknown as number,
      });

      expect(writtenPayload(response).ackTimeoutMs).toBe(1500);
    });
  });

  describe('broadcast payload', () => {
    test('preserves an explicit startedAt and the requiresAck flag', async () => {
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: false,
        ackTimeoutMs: 1000,
        startedAt: '2020-01-02T03:04:05.000Z',
      });

      expect(writtenPayload(response)).toEqual({
        opId: 'op-1',
        requiresAck: false,
        ackTimeoutMs: 1000,
        startedAt: '2020-01-02T03:04:05.000Z',
      });
    });

    test('stamps startedAt with the current time when the payload has none', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2031-05-06T07:08:09.000Z'));
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({ opId: 'op-1', requiresAck: false });

      expect(writtenPayload(response).startedAt).toBe('2031-05-06T07:08:09.000Z');
    });

    test('treats any requiresAck other than boolean true as false', async () => {
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: 'true' as unknown as boolean,
      });

      expect(writtenPayload(response).requiresAck).toBe(false);
      expect(protocol.pendingSelfUpdateAcks.size).toBe(0);
    });

    test('trims the operation id before emitting and tracking it', async () => {
      vi.useFakeTimers();
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      const broadcast = protocol.broadcastSelfUpdate({ opId: '  op-trim  ', requiresAck: true });

      expect(writtenPayload(response).opId).toBe('op-trim');
      expect(protocol.pendingSelfUpdateAcks.has('op-trim')).toBe(true);
      protocol.clearPendingSelfUpdateAcks();
      await broadcast;
    });

    test('writes to clients that have no flush method', async () => {
      const response = createResponse(false);
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await expect(
        protocol.broadcastSelfUpdate({ opId: 'op-1', requiresAck: false }),
      ).resolves.toBeUndefined();

      expect(response.write).toHaveBeenCalledTimes(1);
    });

    test('flushes each client after writing the frame', async () => {
      const response = createResponse();
      const { protocol } = createProtocol({ client: createClient(response, 'token-1') });

      await protocol.broadcastSelfUpdate({ opId: 'op-1', requiresAck: false });

      expect(response.flush).toHaveBeenCalledTimes(1);
    });

    test('routes through broadcastFn instead of writing to the sockets', async () => {
      const response = createResponse();
      const broadcastFn = vi.fn();
      const { protocol } = createProtocol({
        client: createClient(response, 'token-1'),
        broadcastFn,
      });

      await protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: false,
        startedAt: '2020-01-02T03:04:05.000Z',
      });

      expect(broadcastFn).toHaveBeenCalledWith('dd:self-update', {
        opId: 'op-1',
        requiresAck: false,
        ackTimeoutMs: 3000,
        startedAt: '2020-01-02T03:04:05.000Z',
      });
      expect(response.write).not.toHaveBeenCalled();
    });

    test('does not wait for an ack when no client is connected', async () => {
      vi.useFakeTimers();
      const { protocol } = createProtocol();

      await protocol.broadcastSelfUpdate({ opId: 'op-1', requiresAck: true });

      expect(protocol.pendingSelfUpdateAcks.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('pending ack lifecycle', () => {
    test('records the pending entry with the emitted client snapshot', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2031-05-06T07:08:09.000Z'));
      const client = createClient(createResponse(), 'token-1');
      const { protocol } = createProtocol({ client });

      const broadcast = protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });

      const pending = protocol.pendingSelfUpdateAcks.get('op-1');
      expect(pending).toMatchObject({
        operationId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        resolved: false,
      });
      expect(pending?.eligibleClientTokens).toEqual([sha256('token-1')]);
      protocol.clearPendingSelfUpdateAcks();
      await broadcast;
    });

    test('resolves the broadcast and removes the entry when the ack timeout fires', async () => {
      vi.useFakeTimers();
      const { protocol } = createProtocol({ client: createClient(createResponse(), 'token-1') });
      let settled = false;

      const broadcast = protocol
        .broadcastSelfUpdate({ opId: 'op-1', requiresAck: true, ackTimeoutMs: 1000 })
        .then(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      await broadcast;
      expect(settled).toBe(true);
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(false);
    });

    test('an accepted ack marks the entry resolved and cancels the timeout', async () => {
      vi.useFakeTimers();
      const client = createClient(createResponse(), 'token-1');
      const { protocol } = createProtocol({ client });
      const broadcast = protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });
      const pending = protocol.pendingSelfUpdateAcks.get('op-1');
      expect(vi.getTimerCount()).toBe(1);

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-1', { clientId: client.clientId, clientToken: client.clientToken }),
        createJsonResponse(),
      );
      await broadcast;

      expect(pending?.resolved).toBe(true);
      expect(pending?.timeoutHandle).toBeUndefined();
      expect(pending?.resolveWaiter).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(false);
    });

    test('finalizing an entry that is already resolved only drops it', () => {
      const protocol = createProtocol().protocol;
      const resolveWaiter = vi.fn();
      const timeoutHandle = setTimeout(() => undefined, 60_000);
      protocol.pendingSelfUpdateAcks.set('op-resolved', {
        operationId: 'op-resolved',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: [],
        ackedClientIds: new Set<string>(),
        resolved: true,
        resolveWaiter,
        timeoutHandle,
      });

      protocol.clearPendingSelfUpdateAcks();

      expect(protocol.pendingSelfUpdateAcks.size).toBe(0);
      expect(resolveWaiter).not.toHaveBeenCalled();
      clearTimeout(timeoutHandle);
    });

    test('clearPendingSelfUpdateAcks resolves every waiter and empties the map', async () => {
      vi.useFakeTimers();
      const { protocol } = createProtocol({ client: createClient(createResponse(), 'token-1') });
      const first = protocol.broadcastSelfUpdate({ opId: 'op-a', requiresAck: true });
      const second = protocol.broadcastSelfUpdate({ opId: 'op-b', requiresAck: true });
      expect(protocol.pendingSelfUpdateAcks.size).toBe(2);

      protocol.clearPendingSelfUpdateAcks();

      await Promise.all([first, second]);
      expect(protocol.pendingSelfUpdateAcks.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('ack request validation', () => {
    test('rejects a missing request body without reaching the pending lookup', () => {
      const { protocol } = createProtocol();
      protocol.pendingSelfUpdateAcks.set('op-1', {
        operationId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: [],
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(ackRequest('op-1', undefined), res);

      expect(res.status).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith({ error: 'clientId is required', code: 'bad-request' });
    });

    test.each([
      ['operationId', ackRequest('   ', { clientId: 'c', clientToken: 't' })],
      ['clientId', ackRequest('op-1', { clientId: '', clientToken: 't' })],
      ['clientToken', ackRequest('op-1', { clientId: 'c', clientToken: '' })],
    ])('stops after a missing %s and answers exactly once', (field, req) => {
      const { protocol } = createProtocol();
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(req, res);

      expect(res.status).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith({ error: `${field} is required`, code: 'bad-request' });
    });

    test('trims operationId, clientId and clientToken before matching', async () => {
      vi.useFakeTimers();
      const client = createClient(createResponse(), 'token-1');
      const { protocol } = createProtocol({ client });
      const broadcast = protocol.broadcastSelfUpdate({ opId: 'op-1', requiresAck: true });
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(
        ackRequest('  op-1  ', { clientId: '  client-1  ', clientToken: '  token-1  ' }),
        res,
      );
      await broadcast;

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({
        status: 'accepted',
        operationId: 'op-1',
        ackedClients: 1,
        clientsAtEmit: 1,
      });
    });

    test('ignores an ack for an operation with no pending entry', () => {
      const client = createClient(createResponse(), 'token-1');
      const { protocol } = createProtocol({ client });
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-unknown', { clientId: client.clientId, clientToken: client.clientToken }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({
        status: 'ignored',
        operationId: 'op-unknown',
        reason: 'no-pending-ack',
      });
    });
  });

  describe('client token verification', () => {
    function pendingFor(protocol: ReturnType<typeof createProtocol>['protocol'], token: string) {
      protocol.pendingSelfUpdateAcks.set('op-1', {
        operationId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
        createdAtMs: Date.now(),
        clientsAtEmit: 1,
        eligibleClientTokens: [sha256(token)],
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
    }

    test('rejects an unknown token as invalid-or-expired', () => {
      const client = createClient(createResponse(), 'token-1');
      const { protocol } = createProtocol({ client });
      pendingFor(protocol, 'token-1');
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-1', { clientId: client.clientId, clientToken: 'token-unknown' }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-1',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(true);
    });

    test('rejects the placeholder token used for constant-time comparison', () => {
      const { protocol } = createProtocol();
      pendingFor(protocol, 'drydock-sse-dummy-client-token');
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-1', {
          clientId: 'client-1',
          clientToken: 'drydock-sse-dummy-client-token',
        }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-1',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
    });

    test('rejects a registry entry whose stored hash disagrees with its lookup key', () => {
      const client = createClient(createResponse(), 'token-1');
      // Index drift: the hex key matches the presented token, the hash buffer does not.
      client.clientTokenHash = sha256('some-other-token');
      const { protocol } = createProtocol({ client });
      pendingFor(protocol, 'token-1');
      const res = createJsonResponse();

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-1', { clientId: client.clientId, clientToken: client.clientToken }),
        res,
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        status: 'rejected',
        operationId: 'op-1',
        reason: 'invalid-or-expired-client-token',
        code: 'forbidden',
      });
      expect(protocol.pendingSelfUpdateAcks.get('op-1')?.ackedClientIds.size).toBe(0);
    });

    test('a rejected ack leaves the pending entry and its timer alone', async () => {
      vi.useFakeTimers();
      const client = createClient(createResponse(), 'token-1', 'client-1');
      const { protocol } = createProtocol({ client });
      const broadcast = protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });

      protocol.acknowledgeSelfUpdate(
        ackRequest('op-1', { clientId: 'impostor', clientToken: client.clientToken }),
        createJsonResponse(),
      );

      expect(protocol.pendingSelfUpdateAcks.get('op-1')?.resolved).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      protocol.clearPendingSelfUpdateAcks();
      await broadcast;
    });
  });

  describe('stale sweep', () => {
    function seed(protocol: ReturnType<typeof createProtocol>['protocol'], ackTimeoutMs: number) {
      protocol.pendingSelfUpdateAcks.set('op-1', {
        operationId: 'op-1',
        requiresAck: true,
        ackTimeoutMs,
        createdAtMs: 1_000_000,
        clientsAtEmit: 1,
        eligibleClientTokens: [],
        ackedClientIds: new Set<string>(),
        resolved: false,
      });
    }

    test('uses ackTimeout plus the sweep interval when it exceeds the entry ttl', () => {
      const { protocol } = createProtocol();
      seed(protocol, 5000);
      const options = { staleSweepIntervalMs: 1000, staleEntryTtlMs: 1000 };

      protocol.sweepStalePendingSelfUpdateAcks({ ...options, nowMs: 1_000_000 + 5500 });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(true);

      protocol.sweepStalePendingSelfUpdateAcks({ ...options, nowMs: 1_000_000 + 5999 });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(true);

      protocol.sweepStalePendingSelfUpdateAcks({ ...options, nowMs: 1_000_000 + 6000 });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(false);
    });

    test('uses the entry ttl when it exceeds ackTimeout plus the sweep interval', () => {
      const { protocol } = createProtocol();
      seed(protocol, 100);
      const options = { staleSweepIntervalMs: 100, staleEntryTtlMs: 10_000 };

      protocol.sweepStalePendingSelfUpdateAcks({ ...options, nowMs: 1_000_000 + 9999 });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(true);

      protocol.sweepStalePendingSelfUpdateAcks({ ...options, nowMs: 1_000_000 + 10_000 });
      expect(protocol.pendingSelfUpdateAcks.has('op-1')).toBe(false);
    });

    test('a swept entry resolves its waiter and cancels its timer', async () => {
      vi.useFakeTimers();
      const { protocol } = createProtocol({ client: createClient(createResponse(), 'token-1') });
      const broadcast = protocol.broadcastSelfUpdate({
        opId: 'op-1',
        requiresAck: true,
        ackTimeoutMs: 1000,
      });

      protocol.sweepStalePendingSelfUpdateAcks({
        nowMs: Date.now() + 10 * 60 * 1000,
        staleSweepIntervalMs: 1000,
        staleEntryTtlMs: 1000,
      });

      await broadcast;
      expect(protocol.pendingSelfUpdateAcks.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
