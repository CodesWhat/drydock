import { describe, expect, test } from 'vitest';
import {
  AGENT_CONNECTION_LOST_MESSAGE,
  AGENT_REQUEST_CANCELLED_CODE,
  AGENT_REQUEST_TIMEOUT_CODE,
  AGENT_REQUEST_TIMEOUT_MESSAGE,
  AGENT_RESPONSE_TIMEOUT_MESSAGE,
  AgentConnectionLostError,
  AgentRequestCancelledError,
  AgentRequestTimeoutError,
  AgentResponseTimeoutError,
  isAgentRequestTimeoutError,
  isAgentResponseTimeoutError,
} from './AgentRequestTimeoutError.js';

describe('AgentRequestTimeoutError mutants', () => {
  test('the stable codes are the wire values', () => {
    expect(AGENT_REQUEST_TIMEOUT_CODE).toBe('request_timeout');
    expect(AGENT_REQUEST_CANCELLED_CODE).toBe('cancelled');
    expect(new AgentResponseTimeoutError().code).toBe('response_timeout');
  });

  test('error classes carry their name, code and message', () => {
    const request = new AgentRequestTimeoutError();
    expect(request.name).toBe('AgentRequestTimeoutError');
    expect(request.message).toBe(AGENT_REQUEST_TIMEOUT_MESSAGE);
    expect(new AgentRequestTimeoutError('probe').message).toBe(
      `probe. ${AGENT_REQUEST_TIMEOUT_MESSAGE}`,
    );
    expect(new AgentResponseTimeoutError('probe').message).toBe(
      `probe. ${AGENT_RESPONSE_TIMEOUT_MESSAGE}`,
    );
    const lost = new AgentConnectionLostError();
    expect(lost.name).toBe('AgentConnectionLostError');
    expect(lost.message).toBe(AGENT_CONNECTION_LOST_MESSAGE);
    expect(lost).toBeInstanceOf(AgentResponseTimeoutError);
    const cancelled = new AgentRequestCancelledError();
    expect(cancelled.message).toBe('request cancelled');
    expect(cancelled.code).toBe('cancelled');
    expect(new AgentRequestCancelledError('stopped').message).toBe('stopped');
  });

  describe('isAgentRequestTimeoutError', () => {
    test('recognizes the typed error by class even when its code was overwritten', () => {
      const error = new AgentRequestTimeoutError();
      (error as { code: string }).code = 'something-else';
      expect(isAgentRequestTimeoutError(error)).toBe(true);
    });

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'request_timeout'],
      ['a number', 504],
      ['an object with no code or json', {}],
      ['an object with a different code', { code: 'response_timeout' }],
      ['a null json body', { json: null }],
      ['a string json body', { json: 'request-timeout' }],
      ['a json body with another reason', { json: { reason: 'response-timeout' } }],
      ['a response timeout error', new AgentResponseTimeoutError()],
    ])('rejects %s', (_label, value) => {
      expect(isAgentRequestTimeoutError(value)).toBe(false);
    });

    test.each([
      ['the code', { code: 'request_timeout' }],
      ['a docker-modem json reason using the code', { json: { reason: 'request_timeout' } }],
      [
        'a docker-modem json reason using the bridge value',
        { json: { reason: 'request-timeout' } },
      ],
    ])('accepts %s', (_label, value) => {
      expect(isAgentRequestTimeoutError(value)).toBe(true);
    });
  });

  describe('isAgentResponseTimeoutError', () => {
    test('recognizes the typed error by class even when its code was overwritten', () => {
      const error = new AgentResponseTimeoutError();
      (error as { code: string }).code = 'something-else';
      expect(isAgentResponseTimeoutError(error)).toBe(true);
    });

    test('recognizes a lost connection by class', () => {
      const error = new AgentConnectionLostError();
      (error as { code: string }).code = 'something-else';
      expect(isAgentResponseTimeoutError(error)).toBe(true);
    });

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'response_timeout'],
      ['a number', 504],
      ['an object with no code or json', {}],
      ['an object with a different code', { code: 'request_timeout' }],
      ['a null json body', { json: null }],
      ['a string json body', { json: 'response-timeout' }],
      ['a json body with another reason', { json: { reason: 'request-timeout' } }],
      ['a request timeout error', new AgentRequestTimeoutError()],
    ])('rejects %s', (_label, value) => {
      expect(isAgentResponseTimeoutError(value)).toBe(false);
    });

    test.each([
      ['the code', { code: 'response_timeout' }],
      ['a docker-modem json reason using the code', { json: { reason: 'response_timeout' } }],
      [
        'a docker-modem json reason using the bridge value',
        { json: { reason: 'response-timeout' } },
      ],
    ])('accepts %s', (_label, value) => {
      expect(isAgentResponseTimeoutError(value)).toBe(true);
    });
  });
});
