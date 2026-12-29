import crypto from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { createMockRequest, createMockResponse } from '../test/helpers.js';
import {
  createFinalizeSelfUpdateHandler,
  getSelfUpdateFinalizeSecret,
  getSelfUpdateFinalizeSecretForOperation,
  init,
  isLoopbackAddress,
  issueSelfUpdateFinalizeSecret,
  SELF_UPDATE_FINALIZE_SECRET_HEADER,
} from './internal-self-update.js';
import {
  getRouteRoleFloor,
  getRouteScope,
  ROLE_FLOOR_EXEMPT,
  SESSION_ONLY,
} from './route-scopes.js';

const mockGetOperationById = vi.hoisted(() => vi.fn());
const mockMarkOperationTerminal = vi.hoisted(() => vi.fn());
const mockEmitSelfUpdateLifecycle = vi.hoisted(() => vi.fn());
const mockReleaseRetainedSelfUpdateLifecycle = vi.hoisted(() => vi.fn());
const mockSaveStore = vi.hoisted(() => vi.fn());
const mockNotifyHelperCompletion = vi.hoisted(() => vi.fn());

vi.mock('../store/update-operation.js', () => ({
  getOperationById: (...args: unknown[]) => mockGetOperationById(...args),
  markOperationTerminal: (...args: unknown[]) => mockMarkOperationTerminal(...args),
  emitSelfUpdateTerminalLifecycleEvent: (...args: unknown[]) =>
    mockEmitSelfUpdateLifecycle(...args),
}));

vi.mock('../updates/update-locks.js', () => ({
  releaseRetainedSelfUpdateLifecycle: (...args: unknown[]) =>
    mockReleaseRetainedSelfUpdateLifecycle(...args),
}));

vi.mock('../store/index.js', () => ({
  save: (...args: unknown[]) => mockSaveStore(...args),
}));

vi.mock('../triggers/providers/docker/self-update-helper-completion.js', () => ({
  notifySelfUpdateHelperCompletion: (...args: unknown[]) => mockNotifyHelperCompletion(...args),
}));

const processSecret = getSelfUpdateFinalizeSecret();

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function activeOp(overrides: Record<string, unknown> = {}) {
  return {
    id: 'op-123',
    status: 'in-progress',
    phase: 'prepare',
    kind: 'self-update',
    ...overrides,
  };
}

function finalizeRequest(
  options: { body?: unknown; header?: string | undefined; socket?: unknown } = {},
) {
  const hasHeader = 'header' in options;
  const header = hasHeader ? options.header : processSecret;
  return createMockRequest({
    socket: 'socket' in options ? options.socket : { remoteAddress: '127.0.0.1' },
    header: (name: string) =>
      name.toLowerCase() === SELF_UPDATE_FINALIZE_SECRET_HEADER ? header : undefined,
    body:
      'body' in options
        ? options.body
        : { operationId: 'op-123', status: 'succeeded', phase: 'succeeded' },
  });
}

async function finalize(req: ReturnType<typeof finalizeRequest>) {
  const res = createMockResponse();
  await createFinalizeSelfUpdateHandler()(req, res);
  return res;
}

const STATUS_CODE_NAMES: Record<number, string> = {
  400: 'bad-request',
  403: 'forbidden',
  404: 'not-found',
  409: 'conflict',
  503: 'service-unavailable',
};

function expectError(res: ReturnType<typeof createMockResponse>, status: number, message: string) {
  expect(res.status).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(status);
  expect(res.json).toHaveBeenCalledWith({ error: message, code: STATUS_CODE_NAMES[status] });
}

describe('internal-self-update mutation pins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMarkOperationTerminal.mockImplementation((id, patch) => ({ id, ...patch }));
    mockSaveStore.mockResolvedValue(undefined);
  });

  test('the secret header is the documented lowercase name', () => {
    expect(SELF_UPDATE_FINALIZE_SECRET_HEADER).toBe('x-dd-self-update-secret');
  });

  describe('route registration', () => {
    test('exposes one POST route that API keys cannot reach and that skips the role floor', () => {
      const routes = init().stack.flatMap((layer) => (layer.route ? [layer.route] : []));

      expect(routes).toHaveLength(1);
      const [route] = routes;
      expect(route.path).toBe('/self-update/finalize');
      expect(Object.keys(route.methods)).toEqual(['post']);
      const handler = route.stack[0].handle;
      expect(getRouteScope(handler)).toBe(SESSION_ONLY);
      expect(getRouteRoleFloor(handler)).toBe(ROLE_FLOOR_EXEMPT);
    });
  });

  describe('isLoopbackAddress', () => {
    test.each([
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:127.9.9.9',
      '  127.0.0.2  ',
    ])('accepts %s', (address) => {
      expect(isLoopbackAddress(address)).toBe(true);
    });

    test.each([
      '',
      '10.0.0.1',
      '192.168.1.127',
      '10.127.0.1',
      '1127.0.0.1',
      '::2',
      '::ffff:10.0.0.1',
      'localhost',
    ])('rejects %s', (address) => {
      expect(isLoopbackAddress(address)).toBe(false);
    });
  });

  describe('request gating', () => {
    test('rejects a request with no socket instead of throwing', async () => {
      const res = await finalize(finalizeRequest({ socket: undefined }));

      expectError(res, 403, 'Loopback access required');
      expect(mockGetOperationById).not.toHaveBeenCalled();
    });

    test('rejects a non-loopback caller even with the right secret', async () => {
      const res = await finalize(finalizeRequest({ socket: { remoteAddress: '10.1.2.3' } }));

      expectError(res, 403, 'Loopback access required');
      expect(mockGetOperationById).not.toHaveBeenCalled();
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('rejects a non-loopback caller that presents a valid per-operation secret', async () => {
      const { secret, secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));

      const res = await finalize(
        finalizeRequest({ socket: { remoteAddress: '203.0.113.9' }, header: secret }),
      );

      expectError(res, 403, 'Loopback access required');
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });
  });

  describe('body validation', () => {
    test('requires an operationId and does not look anything up', async () => {
      const res = await finalize(finalizeRequest({ body: { status: 'succeeded' } }));

      expectError(res, 400, 'operationId is required');
      expect(mockGetOperationById).not.toHaveBeenCalled();
    });

    test('treats a whitespace-only operationId as missing', async () => {
      const res = await finalize(
        finalizeRequest({ body: { operationId: '   ', status: 'succeeded' } }),
      );

      expectError(res, 400, 'operationId is required');
    });

    test('treats a missing body as a missing operationId', async () => {
      const res = await finalize(finalizeRequest({ body: undefined }));

      expectError(res, 400, 'operationId is required');
    });

    test('requires a terminal status', async () => {
      const res = await finalize(
        finalizeRequest({ body: { operationId: 'op-123', status: 'in-progress' } }),
      );

      expectError(res, 400, 'status must be a terminal update-operation status');
      expect(mockGetOperationById).not.toHaveBeenCalled();
    });

    test('rejects a phase that does not belong to the status', async () => {
      const res = await finalize(
        finalizeRequest({
          body: { operationId: 'op-123', status: 'succeeded', phase: 'rolled-back' },
        }),
      );

      expectError(res, 400, 'phase must be valid for the supplied terminal status');
      expect(mockGetOperationById).not.toHaveBeenCalled();
    });

    test('looks the operation up by its trimmed id', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      await finalize(finalizeRequest({ body: { operationId: '  op-123  ', status: 'succeeded' } }));

      expect(mockGetOperationById).toHaveBeenCalledWith('op-123');
      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-123', { status: 'succeeded' });
    });

    test('passes a trimmed lastError and phase through to the store patch', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      await finalize(
        finalizeRequest({
          body: {
            operationId: 'op-123',
            status: 'failed',
            phase: 'rollback-failed',
            lastError: '  helper crashed  ',
          },
        }),
      );

      expect(mockMarkOperationTerminal).toHaveBeenCalledWith('op-123', {
        status: 'failed',
        phase: 'rollback-failed',
        lastError: 'helper crashed',
      });
    });

    test('drops a whitespace-only lastError and a missing phase from the patch', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      await finalize(
        finalizeRequest({
          body: { operationId: 'op-123', status: 'expired', lastError: '   ' },
        }),
      );

      expect(mockMarkOperationTerminal.mock.calls[0][1]).toStrictEqual({ status: 'expired' });
    });
  });

  describe('operation lookup', () => {
    test('answers 404 when the operation does not exist', async () => {
      mockGetOperationById.mockReturnValue(undefined);

      const res = await finalize(finalizeRequest());

      expectError(res, 404, 'Update operation not found');
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('answers 409 when the operation is not a self-update', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ kind: 'container-update' }));

      const res = await finalize(finalizeRequest());

      expectError(res, 409, 'Update operation is not a self-update operation');
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });
  });

  describe('secret verification', () => {
    const forbidden = 'Valid self-update finalize secret required';

    test('accepts a padded header value after trimming it', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      const res = await finalize(finalizeRequest({ header: `  ${processSecret}  ` }));

      expect(res.status).toHaveBeenCalledWith(202);
      expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
    });

    test('treats a whitespace-only header as no secret', async () => {
      const { secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));

      const res = await finalize(finalizeRequest({ header: '     ' }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('hashed row: rejects a request with no header', async () => {
      const { secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));

      const res = await finalize(finalizeRequest({ header: undefined }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('hashed row: rejects the process-level secret', async () => {
      const { secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));

      const res = await finalize(finalizeRequest({ header: processSecret }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('hashed row: rejects a stored hash of the wrong length without throwing', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: 'abc123' }));

      const res = await finalize(finalizeRequest({ header: 'x'.repeat(24) }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('hashed row: accepts the matching per-operation secret and forgets it afterwards', async () => {
      const { secret, secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));
      expect(getSelfUpdateFinalizeSecretForOperation('op-123')).toBe(secret);

      const res = await finalize(finalizeRequest({ header: secret }));

      expect(res.status).toHaveBeenCalledWith(202);
      expect(getSelfUpdateFinalizeSecretForOperation('op-123')).toBe(processSecret);
    });

    test('a whitespace-only stored hash falls back to the process-level secret', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: '   ' }));

      const accepted = await finalize(finalizeRequest({ header: processSecret }));
      expect(accepted.status).toHaveBeenCalledWith(202);

      vi.clearAllMocks();
      mockMarkOperationTerminal.mockImplementation((id, patch) => ({ id, ...patch }));
      mockSaveStore.mockResolvedValue(undefined);
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: '   ' }));

      const rejected = await finalize(finalizeRequest({ header: sha256Hex('   ') }));
      expectError(rejected, 403, forbidden);
    });

    test('a non-string stored hash falls back to the process-level secret', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: 42 }));

      const res = await finalize(finalizeRequest({ header: processSecret }));

      expect(res.status).toHaveBeenCalledWith(202);
    });

    test('legacy row: rejects a missing header', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      const res = await finalize(finalizeRequest({ header: undefined }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('legacy row: rejects a wrong secret of the same length', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      const res = await finalize(finalizeRequest({ header: 'a'.repeat(processSecret.length) }));

      expectError(res, 403, forbidden);
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('legacy row: rejects a wrong secret of a different length', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      const res = await finalize(finalizeRequest({ header: 'short' }));

      expectError(res, 403, forbidden);
    });
  });

  describe('already-terminal replays', () => {
    test.each(['succeeded', 'rolled-back', 'failed', 'expired'])(
      'answers 202 ignored for a %s operation without touching the store patch',
      async (status) => {
        mockGetOperationById.mockReturnValue(activeOp({ status }));

        const res = await finalize(finalizeRequest());

        expect(res.status).toHaveBeenCalledWith(202);
        expect(res.json).toHaveBeenCalledWith({
          status: 'ignored',
          operationId: 'op-123',
          reason: 'already-terminal',
        });
        expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
        expect(mockEmitSelfUpdateLifecycle).not.toHaveBeenCalled();
      },
    );

    test('does not treat an in-progress operation as already terminal', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ status: 'in-progress' }));

      const res = await finalize(finalizeRequest());

      expect(res.json).toHaveBeenCalledWith({ status: 'accepted', operationId: 'op-123' });
      expect(mockMarkOperationTerminal).toHaveBeenCalledTimes(1);
    });

    test('answers 503 when persisting the replay fails', async () => {
      mockSaveStore.mockRejectedValueOnce(new Error('disk full'));
      mockGetOperationById.mockReturnValue(
        activeOp({ status: 'succeeded', helperLifecycleOwner: 'surviving-process' }),
      );

      const res = await finalize(finalizeRequest());

      expectError(res, 503, 'Self-update terminal state was not saved');
      expect(mockNotifyHelperCompletion).not.toHaveBeenCalled();
      expect(mockReleaseRetainedSelfUpdateLifecycle).not.toHaveBeenCalled();
    });

    test.each([
      ['succeeded', 'succeeded', 'boom'],
      ['rolled-back', 'rolled-back', undefined],
    ])(
      'replays the stored %s outcome to a surviving helper (lastError %s)',
      async (status, expectedStatus, lastError) => {
        mockGetOperationById.mockReturnValue(
          activeOp({
            status,
            helperLifecycleOwner: 'surviving-process',
            ...(lastError ? { lastError } : {}),
          }),
        );

        await finalize(finalizeRequest());

        expect(mockNotifyHelperCompletion).toHaveBeenCalledTimes(1);
        expect(mockNotifyHelperCompletion.mock.calls[0][0]).toBe('op-123');
        expect(mockNotifyHelperCompletion.mock.calls[0][1]).toStrictEqual({
          status: expectedStatus,
          ...(lastError ? { lastError } : {}),
        });
      },
    );

    test('ignores a non-string stored lastError when replaying', async () => {
      mockGetOperationById.mockReturnValue(
        activeOp({ status: 'succeeded', helperLifecycleOwner: 'surviving-process', lastError: 7 }),
      );

      await finalize(finalizeRequest());

      expect(mockNotifyHelperCompletion.mock.calls[0][1]).toStrictEqual({ status: 'succeeded' });
    });

    test.each([
      ['failed', 'surviving-process'],
      ['expired', 'surviving-process'],
      ['succeeded', undefined],
      ['rolled-back', 'detached'],
    ])('does not replay a %s operation owned by %s', async (status, owner) => {
      mockGetOperationById.mockReturnValue(activeOp({ status, helperLifecycleOwner: owner }));

      await finalize(finalizeRequest());

      expect(mockNotifyHelperCompletion).not.toHaveBeenCalled();
    });

    test('replay releases the retained lifecycle for a surviving helper', async () => {
      mockGetOperationById.mockReturnValue(
        activeOp({ status: 'succeeded', helperLifecycleOwner: 'surviving-process' }),
      );

      await finalize(finalizeRequest());

      expect(mockReleaseRetainedSelfUpdateLifecycle).toHaveBeenCalledWith('op-123');
    });
  });

  describe('active finalization', () => {
    test('answers 409 when the store cannot finalize the operation', async () => {
      mockGetOperationById.mockReturnValue(activeOp());
      mockMarkOperationTerminal.mockReturnValue(undefined);

      const res = await finalize(finalizeRequest());

      expectError(res, 409, 'Update operation could not be finalized');
      expect(mockSaveStore).not.toHaveBeenCalled();
      expect(mockEmitSelfUpdateLifecycle).not.toHaveBeenCalled();
    });

    test('answers 409 for a skipped-dependency status the patch switch does not handle', async () => {
      mockGetOperationById.mockReturnValue(activeOp());
      mockMarkOperationTerminal.mockClear();

      const res = await finalize(
        finalizeRequest({
          body: {
            operationId: 'op-123',
            status: 'skipped-dependency',
            phase: 'skipped-dependency',
          },
        }),
      );

      expectError(res, 409, 'Update operation could not be finalized');
      expect(mockMarkOperationTerminal).not.toHaveBeenCalled();
    });

    test('answers 503 and stays silent when persisting fails', async () => {
      mockSaveStore.mockRejectedValueOnce(new Error('disk full'));
      mockGetOperationById.mockReturnValue(activeOp({ helperLifecycleOwner: 'surviving-process' }));

      const res = await finalize(finalizeRequest());

      expectError(res, 503, 'Self-update terminal state was not saved');
      expect(mockNotifyHelperCompletion).not.toHaveBeenCalled();
      expect(mockReleaseRetainedSelfUpdateLifecycle).not.toHaveBeenCalled();
      expect(mockEmitSelfUpdateLifecycle).not.toHaveBeenCalled();
    });

    test('accepts, emits the lifecycle event once and answers with the exact body', async () => {
      mockGetOperationById.mockReturnValue(activeOp());

      const res = await finalize(finalizeRequest());

      expect(res.status).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({ status: 'accepted', operationId: 'op-123' });
      expect(mockEmitSelfUpdateLifecycle).toHaveBeenCalledTimes(1);
      expect(mockEmitSelfUpdateLifecycle).toHaveBeenCalledWith({
        id: 'op-123',
        status: 'succeeded',
        phase: 'succeeded',
      });
    });

    test.each([
      ['succeeded', 'surviving-process', true],
      ['rolled-back', 'surviving-process', true],
      ['failed', 'surviving-process', false],
      ['expired', 'surviving-process', false],
      ['succeeded', undefined, false],
      ['rolled-back', 'detached', false],
    ])('finalizing as %s for owner %s notifies the helper: %s', async (status, owner, notified) => {
      mockGetOperationById.mockReturnValue(activeOp({ helperLifecycleOwner: owner }));

      await finalize(finalizeRequest({ body: { operationId: 'op-123', status } }));

      expect(mockNotifyHelperCompletion).toHaveBeenCalledTimes(notified ? 1 : 0);
    });

    test('notifies the helper with the trimmed lastError', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ helperLifecycleOwner: 'surviving-process' }));

      await finalize(
        finalizeRequest({
          body: { operationId: 'op-123', status: 'rolled-back', lastError: ' boom ' },
        }),
      );

      expect(mockNotifyHelperCompletion.mock.calls[0][0]).toBe('op-123');
      expect(mockNotifyHelperCompletion.mock.calls[0][1]).toStrictEqual({
        status: 'rolled-back',
        lastError: 'boom',
      });
    });

    test('notifies the helper without a lastError key when none was supplied', async () => {
      mockGetOperationById.mockReturnValue(activeOp({ helperLifecycleOwner: 'surviving-process' }));

      await finalize(finalizeRequest());

      expect(mockNotifyHelperCompletion.mock.calls[0][1]).toStrictEqual({ status: 'succeeded' });
    });

    test('releases the retained lifecycle after a rollback and forgets the secret', async () => {
      const { secret, secretHash } = issueSelfUpdateFinalizeSecret('op-123');
      mockGetOperationById.mockReturnValue(activeOp({ finalizeSecretHash: secretHash }));

      await finalize(
        finalizeRequest({
          header: secret,
          body: { operationId: 'op-123', status: 'rolled-back' },
        }),
      );

      expect(mockReleaseRetainedSelfUpdateLifecycle).toHaveBeenCalledWith('op-123');
      expect(getSelfUpdateFinalizeSecretForOperation('op-123')).toBe(processSecret);
    });
  });
});
