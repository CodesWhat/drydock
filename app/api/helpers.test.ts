import { sanitizeLogParam } from '../log/sanitize.js';
import { createContainerFixture, createMockResponse } from '../test/helpers.js';

const {
  mockLogInfo,
  mockLogWarn,
  mockLogDebug,
  mockLogError,
  mockRecordAuditEvent,
  mockSendErrorResponse,
} = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
  mockLogDebug: vi.fn(),
  mockLogError: vi.fn(),
  mockRecordAuditEvent: vi.fn(),
  mockSendErrorResponse: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: () => ({
      info: mockLogInfo,
      warn: mockLogWarn,
      debug: mockLogDebug,
      error: mockLogError,
    }),
  },
}));

vi.mock('./audit-events.js', () => ({
  recordAuditEvent: mockRecordAuditEvent,
}));

vi.mock('./error-response.js', () => ({
  sendErrorResponse: mockSendErrorResponse,
}));

import {
  AGENT_REQUEST_TIMEOUT_MESSAGE,
  AGENT_RESPONSE_TIMEOUT_MESSAGE,
  AgentConnectionLostError,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
} from '../agent/AgentRequestTimeoutError.js';
import { handleContainerActionError, sanitizeApiError } from './helpers.js';

describe('sanitizeApiError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('returns generic invalid request message for Joi validation errors', () => {
    const error = {
      isJoi: true,
      message: '"enabled" must be a boolean',
      details: [{ message: '"enabled" must be a boolean' }],
    };

    expect(sanitizeApiError(error)).toBe('Invalid request parameters');
    expect(mockLogWarn).toHaveBeenCalledWith(
      expect.stringContaining('"enabled" must be a boolean'),
    );
  });

  test('treats Joi-like payloads with invalid details shape as internal errors', () => {
    const error = {
      isJoi: true,
      message: '"name" is required',
      details: 'invalid-details-shape',
    };

    expect(sanitizeApiError(error)).toBe('Internal server error');
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('"name" is required'));
  });

  test('falls back to Joi message when detail messages are empty or non-string', () => {
    const error = {
      isJoi: true,
      message: '"name" is required',
      details: [{ message: 42 }, { message: '   ' }],
    };

    expect(sanitizeApiError(error)).toBe('Invalid request parameters');
    expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('"name" is required'));
  });

  test('logs the trimmed detail messages joined with commas, skipping blank ones', () => {
    const error = {
      isJoi: true,
      message: 'fallback message',
      details: [{ message: '  first problem ' }, { message: '   ' }, { message: 'second problem' }],
    };

    expect(sanitizeApiError(error)).toBe('Invalid request parameters');
    expect(mockLogWarn).toHaveBeenCalledWith(
      'API validation error (first problem, second problem)',
    );
  });

  test('skips empty entries in the details list', () => {
    const error = {
      isJoi: true,
      message: 'fallback message',
      details: [null, undefined, { message: 'real problem' }],
    };

    expect(sanitizeApiError(error)).toBe('Invalid request parameters');
    expect(mockLogWarn).toHaveBeenCalledWith('API validation error (real problem)');
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['an object without isJoi', { message: 'plain failure', details: [{ message: 'x' }] }],
    ['an object with a non-true isJoi', { isJoi: 'yes', message: 'odd failure', details: [] }],
  ])('treats %s as an internal error', (_label, error) => {
    expect(sanitizeApiError(error)).toBe('Internal server error');
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('Unhandled API error'));
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('returns generic internal server message for unexpected errors', () => {
    expect(sanitizeApiError(new Error('database offline'))).toBe('Internal server error');
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('database offline'));
  });

  test('returns generic internal server message for non-Error values', () => {
    expect(sanitizeApiError('boom')).toBe('Internal server error');
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});

describe('handleContainerActionError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('sanitizes warning log data, records error audit, and returns 500 response', () => {
    const res = createMockResponse();
    const warn = vi.fn();
    const container = createContainerFixture({
      id: 'container-1',
      name: 'nginx',
      image: { name: 'library/nginx' },
    }) as any;
    const id = 'api-id-\n01';
    const error = new Error('docker stop failed\nreason: timeout');

    const returnedMessage = handleContainerActionError({
      error,
      action: 'container-stop',
      actionLabel: 'stopping',
      id,
      container,
      log: { warn } as any,
      res: res as any,
    });

    expect(returnedMessage).toBe(error.message);
    expect(warn).toHaveBeenCalledWith(
      `Error stopping container ${sanitizeLogParam(id)} (${sanitizeLogParam(error.message)})`,
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'container-stop',
      container,
      status: 'error',
      details: error.message,
    });
    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      res,
      500,
      'Unable to complete container action',
    );
  });

  test.each([
    ['a typed agent timeout', new AgentRequestTimeoutError()],
    [
      'a Docker client error carrying the bridge reason',
      Object.assign(new Error('(HTTP code 504) unexpected - timed out'), {
        statusCode: 504,
        json: { reason: 'request-timeout' },
      }),
    ],
    [
      'a Docker client error carrying the agent code as the reason',
      Object.assign(new Error('(HTTP code 504) unexpected - timed out'), {
        statusCode: 504,
        json: { reason: 'request_timeout' },
      }),
    ],
  ])('answers %s with a 504 and the readable message', (_label, error) => {
    const res = createMockResponse();
    const container = createContainerFixture({ id: 'c1', name: 'nginx' }) as any;

    handleContainerActionError({
      error,
      action: 'container-stop',
      actionLabel: 'stopping',
      id: 'c1',
      container,
      log: { warn: vi.fn() } as any,
      res: res as any,
    });

    expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 504, {
      message: AGENT_REQUEST_TIMEOUT_MESSAGE,
      details: { reason: 'request-timeout' },
    });
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'container-stop', status: 'error' }),
    );
  });

  test.each([
    [
      'a typed controller timeout',
      new AgentResponseTimeoutError('Request abc timed out after 30000ms'),
    ],
    ['a connection that dropped after the request was sent', new AgentConnectionLostError()],
    [
      'a Docker client error carrying the bridge response-timeout reason',
      Object.assign(new Error('(HTTP code 504) unexpected - no response'), {
        statusCode: 504,
        json: { reason: 'response-timeout' },
      }),
    ],
  ])('answers %s with a 504 that says no response came back', (_label, error) => {
    const res = createMockResponse();
    const container = createContainerFixture({ id: 'c1', name: 'nginx' }) as any;

    handleContainerActionError({
      error,
      action: 'container-stop',
      actionLabel: 'stopping',
      id: 'c1',
      container,
      log: { warn: vi.fn() } as any,
      res: res as any,
    });

    expect(mockSendErrorResponse).toHaveBeenCalledWith(res, 504, {
      message: AGENT_RESPONSE_TIMEOUT_MESSAGE,
      details: { reason: 'response-timeout' },
    });
    expect(mockSendErrorResponse).not.toHaveBeenCalledWith(res, 504, {
      message: AGENT_REQUEST_TIMEOUT_MESSAGE,
      details: { reason: 'request-timeout' },
    });
  });

  test('keeps a request that never reached the agent on the generic 500', () => {
    const res = createMockResponse();
    const container = createContainerFixture({ id: 'c1', name: 'nginx' }) as any;

    handleContainerActionError({
      error: new Error('connection closed'),
      action: 'container-stop',
      actionLabel: 'stopping',
      id: 'c1',
      container,
      log: { warn: vi.fn() } as any,
      res: res as any,
    });

    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      res,
      500,
      'Unable to complete container action',
    );
    expect(mockSendErrorResponse).not.toHaveBeenCalledWith(res, 504, expect.anything());
  });

  test('stringifies non-Error failures for audit details and return value', () => {
    const res = createMockResponse();
    const warn = vi.fn();
    const container = createContainerFixture({
      id: 'container-2',
      name: 'redis',
      image: { name: 'library/redis' },
    }) as any;

    const returnedMessage = handleContainerActionError({
      error: 503,
      action: 'container-start',
      actionLabel: 'starting',
      id: 'redis-1',
      container,
      log: { warn } as any,
      res: res as any,
    });

    expect(returnedMessage).toBe('503');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'container-start',
      container,
      status: 'error',
      details: '503',
    });
    expect(mockSendErrorResponse).toHaveBeenCalledWith(
      res,
      500,
      'Unable to complete container action',
    );
  });
});
