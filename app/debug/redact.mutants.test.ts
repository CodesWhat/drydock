import { redactDebugDump } from './redact.js';

describe('debug/redact key tokens', () => {
  test('a sensitive word split across key segments is still redacted', () => {
    expect(redactDebugDump({ to_ken: 'abc', host: 'h' })).toEqual({
      to_ken: '[REDACTED]',
      host: 'h',
    });
  });
});
