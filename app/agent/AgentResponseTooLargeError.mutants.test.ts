import {
  AGENT_RESPONSE_TOO_LARGE_CODE,
  AgentResponseTooLargeError,
} from './AgentResponseTooLargeError.js';

describe('AgentResponseTooLargeError', () => {
  test('carries its class name, stable code and default message', () => {
    const error = new AgentResponseTooLargeError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AgentResponseTooLargeError');
    expect(error.code).toBe(AGENT_RESPONSE_TOO_LARGE_CODE);
    expect(error.message).toBe(
      'Agent response exceeds the 16 MiB limit for a buffered request; use a streaming request',
    );
  });

  test('keeps a supplied message and falls back for an empty one', () => {
    expect(new AgentResponseTooLargeError('custom').message).toBe('custom');
    expect(new AgentResponseTooLargeError('').message).toContain('16 MiB');
  });
});
