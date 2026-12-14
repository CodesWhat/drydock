import { EventEmitter } from 'node:events';
import type { InventoryRefreshOptions } from '../../model/inventory-refresh.js';
import * as registry from '../../registry/index.js';
import { refreshWatcherInventory } from './watcher-inventory.js';

vi.mock('../../registry/index.js', () => ({ getState: vi.fn() }));

const operationId = '86348658-1933-4508-b3b7-52f7fdbed909';

function request(body: unknown = { operationId }) {
  return Object.assign(new EventEmitter(), {
    params: { type: 'docker', name: 'Local' },
    body,
  });
}

function response() {
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  });
}

function okResult(options: InventoryRefreshOptions) {
  return {
    context: {
      origin: 'inventory' as const,
      operationId: options.operationId!,
      source: { type: 'docker' as const, name: 'Local' },
    },
    containers: [],
    removedIds: [],
    errors: [],
    authoritative: true,
  };
}

function useWatcher(refreshInventory: (options: InventoryRefreshOptions) => Promise<unknown>) {
  const watcher = { refreshInventory: vi.fn(refreshInventory) };
  vi.mocked(registry.getState).mockReturnValue({ watcher: { 'docker.Local': watcher } } as never);
  return watcher;
}

beforeEach(() => vi.clearAllMocks());

describe('operation id validation', () => {
  test.each([
    ['prefixed', `x${operationId}`],
    ['suffixed', `${operationId}x`],
  ])('rejects a %s operation id with an exact error body', async (_label, value) => {
    const res = response();
    await refreshWatcherInventory(request({ operationId: value }) as never, res as never);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Inventory refresh requires a valid operationId',
      code: 'bad-request',
    });
    expect(registry.getState).not.toHaveBeenCalled();
  });

  test('rejects a non-string operation id that stringifies to a valid uuid', async () => {
    const res = response();
    await refreshWatcherInventory(request({ operationId: [operationId] }) as never, res as never);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(registry.getState).not.toHaveBeenCalled();
  });
});

describe('component lookup and results', () => {
  test('answers 404 with the exact message for an unknown watcher', async () => {
    vi.mocked(registry.getState).mockReturnValue({ watcher: {} } as never);
    const res = response();
    await refreshWatcherInventory(request() as never, res as never);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Component not found', code: 'not-found' });
  });

  test('keeps the result authoritative while the watcher is still registered', async () => {
    useWatcher(async (options) => okResult(options));
    const res = response();
    await refreshWatcherInventory(request() as never, res as never);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ authoritative: true }));
  });

  test('answers 500 with a fixed message for an unexpected failure', async () => {
    useWatcher(async () => {
      throw new Error('boom-secret');
    });
    const res = response();
    await refreshWatcherInventory(request() as never, res as never);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Inventory refresh failed',
      code: 'internal-error',
    });
  });

  test('passes the operation error status and message through', async () => {
    vi.mocked(registry.getState).mockReturnValue({ watcher: { 'docker.Local': {} } } as never);
    const res = response();
    await refreshWatcherInventory(request() as never, res as never);
    expect(res.status).toHaveBeenCalledWith(501);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Inventory refresh is not supported by this watcher',
      code: 'not-implemented',
    });
  });
});

describe('client disconnect handling', () => {
  test.each(['aborted', 'close'] as const)(
    'a %s event while the response is open cancels the refresh and marks it stale',
    async (event) => {
      let current: boolean | undefined;
      useWatcher(async (options) => {
        (event === 'aborted' ? req : res).emit(event);
        current = options.isCurrent!();
        return okResult(options);
      });
      const req = request();
      const res = response();
      await refreshWatcherInventory(req as never, res as never);
      expect(current).toBe(false);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          authoritative: false,
          errors: [{ phase: 'stale', message: 'Inventory request is no longer current' }],
        }),
      );
    },
  );

  test('a close event after the response ended does not cancel the refresh', async () => {
    let current: boolean | undefined;
    const res = response();
    useWatcher(async (options) => {
      res.writableEnded = true;
      res.emit('close');
      current = options.isCurrent!();
      return okResult(options);
    });
    await refreshWatcherInventory(request() as never, res as never);
    expect(current).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
  });
});
