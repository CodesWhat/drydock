import { describe, expect, test, vi } from 'vitest';
import { createMockResponse } from '../test/helpers.js';
import { API_ERROR_CODES } from './error-codes.js';
import { sendErrorResponse } from './error-response.js';

describe('sendErrorResponse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('uses explicit message when provided', () => {
    const res = createMockResponse();

    sendErrorResponse(res, 400, 'Bad payload');

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Bad payload', code: 'bad-request' });
  });

  test('uses standard status text when message is omitted', () => {
    const res = createMockResponse();

    sendErrorResponse(res, 404);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Not Found', code: 'not-found' });
  });

  test('falls back to generic message when status text is unknown', () => {
    const res = createMockResponse();

    sendErrorResponse(res, 799);

    expect(res.status).toHaveBeenCalledWith(799);
    expect(res.json).toHaveBeenCalledWith({ error: 'Error', code: 'internal-error' });
  });

  test('supports options object with explicit message and details', () => {
    const res = createMockResponse();

    sendErrorResponse(res, 422, {
      message: 'Validation failed',
      details: { field: 'name' },
    });

    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Validation failed',
      code: 'unprocessable',
      details: { field: 'name' },
    });
  });

  test.each([
    [400, 'bad-request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not-found'],
    [409, 'conflict'],
    [410, 'gone'],
    [413, 'payload-too-large'],
    [415, 'unsupported-media-type'],
    [422, 'unprocessable'],
    [423, 'locked'],
    [428, 'precondition-required'],
    [429, 'rate-limited'],
    [500, 'internal-error'],
    [501, 'not-implemented'],
    [502, 'bad-gateway'],
    [503, 'service-unavailable'],
    [504, 'gateway-timeout'],
  ])('defaults the code for status %i to %s', (status, code) => {
    const res = createMockResponse();

    sendErrorResponse(res, status, 'x');

    expect(res.json).toHaveBeenCalledWith({ error: 'x', code });
  });

  test('falls back to the class code for a status with no entry of its own', () => {
    const clientError = createMockResponse();
    const serverError = createMockResponse();

    sendErrorResponse(clientError, 408, 'Timed out');
    sendErrorResponse(serverError, 507, 'Full');

    expect(clientError.json).toHaveBeenCalledWith({ error: 'Timed out', code: 'bad-request' });
    expect(serverError.json).toHaveBeenCalledWith({ error: 'Full', code: 'internal-error' });
  });

  test('an explicit code wins over the status default', () => {
    const res = createMockResponse();

    sendErrorResponse(res, 409, {
      message: 'Stale',
      code: API_ERROR_CODES.STALE_REVISION,
      details: { revision: 3 },
    });

    expect(res.json).toHaveBeenCalledWith({
      error: 'Stale',
      code: 'stale-revision',
      details: { revision: 3 },
    });
  });
});
