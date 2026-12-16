import { createMockResponse } from '../test/helpers.js';

const {
  mockRouter,
  mockGetOperationById,
  mockGetOperationOutcomeSummary,
  mockRequestOperationCancellation,
  mockRecordAuditEvent,
} = vi.hoisted(() => ({
  mockGetOperationOutcomeSummary: vi.fn(),
  mockRecordAuditEvent: vi.fn(),
  mockRouter: {
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
  mockGetOperationById: vi.fn(),
  mockRequestOperationCancellation: vi.fn(),
}));

vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));

vi.mock('express', () => ({
  default: { Router: vi.fn(() => mockRouter) },
}));

vi.mock('nocache', () => ({ default: vi.fn(() => 'nocache-middleware') }));

vi.mock('../store/update-operation', () => ({
  getOperationById: mockGetOperationById,
  getOperationOutcomeSummary: mockGetOperationOutcomeSummary,
  OPERATION_SUMMARY_RANGES: ['7d', '30d', '90d'],
  requestOperationCancellation: mockRequestOperationCancellation,
  toApiUpdateOperation: (op: Record<string, unknown>) => {
    const { container: _container, ...rest } = op;
    return rest;
  },
}));

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));

import * as operationRouter from './operation.js';
import { getRouteScope } from './route-scopes.js';

describe('Operation Router', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should initialize router with nocache and cancel route', () => {
    const router = operationRouter.init();

    expect(router.use).toHaveBeenCalledWith('nocache-middleware');
    expect(router.post).toHaveBeenCalledWith('/:id/cancel', expect.any(Function));
  });

  describe('GET /summary', () => {
    const summary = {
      range: '30d',
      from: '2026-11-16T00:00:00.000Z',
      to: '2026-12-15T10:00:00.000Z',
      days: [],
      totals: { applied: 0, failed: 0, rolledBack: 0 },
    };

    function getHandler() {
      operationRouter.init();
      return mockRouter.get.mock.calls.find((c) => c[0] === '/summary')[1];
    }

    test('registers the route at the read scope', () => {
      expect(getRouteScope(getHandler())).toBe('read');
    });

    test('defaults to 30d without by-agent', () => {
      mockGetOperationOutcomeSummary.mockReturnValue(summary);
      const res = createMockResponse();

      getHandler()({ query: {} }, res);

      expect(mockGetOperationOutcomeSummary).toHaveBeenCalledWith('30d', { byAgent: false });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(summary);
    });

    test.each(['7d', '30d', '90d'])('accepts range=%s', (range) => {
      mockGetOperationOutcomeSummary.mockReturnValue(summary);
      const res = createMockResponse();

      getHandler()({ query: { range } }, res);

      expect(mockGetOperationOutcomeSummary).toHaveBeenCalledWith(range, { byAgent: false });
    });

    test('passes by=agent through', () => {
      mockGetOperationOutcomeSummary.mockReturnValue(summary);

      getHandler()({ query: { range: '7d', by: 'agent' } }, createMockResponse());

      expect(mockGetOperationOutcomeSummary).toHaveBeenCalledWith('7d', { byAgent: true });
    });

    test.each([
      ['1d', undefined],
      ['', undefined],
      [['7d', '30d'], undefined],
      ['30d', 'container'],
    ])('returns 400 with a code for range=%j by=%j', (range, by) => {
      const res = createMockResponse();

      getHandler()({ query: { range, by } }, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'bad-request', error: expect.any(String) }),
      );
      expect(mockGetOperationOutcomeSummary).not.toHaveBeenCalled();
    });

    test('returns 500 when the store throws', () => {
      mockGetOperationOutcomeSummary.mockImplementation(() => {
        throw new Error('store exploded');
      });
      const res = createMockResponse();

      getHandler()({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Internal server error',
        code: 'internal-error',
      });
    });

    test('denies an API key without the read scope and lets one with it through', () => {
      mockGetOperationOutcomeSummary.mockReturnValue(summary);
      const denied = createMockResponse();
      getHandler()(
        {
          query: {},
          principal: {
            kind: 'api-key',
            username: 'bot',
            keyId: 'k1',
            scopes: ['containers:update'],
          },
        },
        denied,
      );
      expect(denied.status).toHaveBeenCalledWith(403);
      expect(mockGetOperationOutcomeSummary).not.toHaveBeenCalled();

      const allowed = createMockResponse();
      getHandler()(
        {
          query: {},
          principal: { kind: 'api-key', username: 'bot', keyId: 'k1', scopes: ['read'] },
        },
        allowed,
      );
      expect(allowed.status).toHaveBeenCalledWith(200);
    });
  });

  describe('POST /:id/cancel', () => {
    function getHandler() {
      operationRouter.init();
      return mockRouter.post.mock.calls.find((c) => c[0] === '/:id/cancel')[1];
    }

    test('returns 404 when operation is not found', () => {
      mockGetOperationById.mockReturnValue(undefined);
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'missing-op' } }, res);

      expect(mockGetOperationById).toHaveBeenCalledWith('missing-op');
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Operation not found', code: 'not-found' });
    });

    test('returns 409 when operation is already terminal', () => {
      mockRecordAuditEvent.mockClear();
      mockGetOperationById.mockReturnValue({ id: 'op-1', status: 'succeeded' });
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-1' } }, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Operation is not active',
        status: 'succeeded',
        code: 'conflict',
      });
    });

    test.each(['rolled-back', 'failed'])('returns 409 when operation is already %s', (status) => {
      mockGetOperationById.mockReturnValue({ id: 'op-terminal', status });
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-terminal' } }, res);

      expect(mockRequestOperationCancellation).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Operation is not active',
        status,
        code: 'conflict',
      });
    });

    test('returns 200 with cancelled operation when queued', () => {
      const queued = { id: 'op-2', status: 'queued', containerName: 'web' };
      const cancelled = {
        id: 'op-2',
        status: 'failed',
        phase: 'failed',
        lastError: 'Cancelled by operator',
        completedAt: '2026-04-29T00:00:00.000Z',
        containerName: 'web',
      };
      mockGetOperationById.mockReturnValue(queued);
      mockRequestOperationCancellation.mockReturnValue({
        outcome: 'cancelled',
        operation: cancelled,
      });
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-2' } }, res);

      expect(mockRequestOperationCancellation).toHaveBeenCalledWith('op-2');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ data: cancelled });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith({
        action: 'operation-cancelled',
        status: 'success',
        containerName: 'web',
        details: 'operation=op-2; outcome=cancelled',
      });
    });

    test('returns 202 with cancel-requested operation when in-progress', () => {
      const inProgress = { id: 'op-3', status: 'in-progress', containerName: 'web' };
      const flagged = {
        id: 'op-3',
        status: 'in-progress',
        phase: 'pulling',
        cancelRequested: true,
        containerName: 'web',
      };
      mockGetOperationById.mockReturnValue(inProgress);
      mockRequestOperationCancellation.mockReturnValue({
        outcome: 'cancel-requested',
        operation: flagged,
      });
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-3' } }, res);

      expect(mockRequestOperationCancellation).toHaveBeenCalledWith('op-3');
      expect(res.status).toHaveBeenCalledWith(202);
      expect(res.json).toHaveBeenCalledWith({ data: flagged });
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(
        expect.objectContaining({ details: 'operation=op-3; outcome=cancel-requested' }),
      );
    });

    test('returns 404 when requestOperationCancellation returns undefined after pre-check', () => {
      mockGetOperationById.mockReturnValue({ id: 'op-4', status: 'queued' });
      mockRequestOperationCancellation.mockReturnValue(undefined);
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-4' } }, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ error: 'Operation not found', code: 'not-found' });
    });

    test('returns 500 when store throws', () => {
      mockGetOperationById.mockImplementation(() => {
        throw new Error('store exploded');
      });
      const handler = getHandler();
      const res = createMockResponse();

      handler({ params: { id: 'op-5' } }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Internal server error',
        code: 'internal-error',
      });
    });
  });
});
