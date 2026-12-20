import { createHash, getFips } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { describe, expect, test, vi } from 'vitest';
import { checkFipsRuntime } from './fips.js';

vi.mock('node:crypto', { spy: true });
vi.mock('node:tls', { spy: true });

describe('FIPS runtime preflight', () => {
  test('requires the Node FIPS setting', () => {
    vi.mocked(getFips).mockReturnValueOnce(0);
    expect(checkFipsRuntime()).toBe(false);
  });
  test('requires the expected SHA-256 result', () => {
    vi.mocked(getFips).mockReturnValueOnce(1);
    vi.mocked(createHash).mockReturnValueOnce(createHash('sha256').update('wrong'));
    expect(checkFipsRuntime()).toBe(false);
  });
  test('rejects an unavailable TLS provider', () => {
    vi.mocked(getFips).mockReturnValueOnce(1);
    vi.mocked(createSecureContext).mockImplementationOnce(() => {
      throw new Error('Unavailable');
    });
    expect(checkFipsRuntime()).toBe(false);
  });
  test('passes when the flag and runtime probes succeed', () => {
    vi.mocked(getFips).mockReturnValueOnce(1);
    expect(checkFipsRuntime()).toBe(true);
  });
});
