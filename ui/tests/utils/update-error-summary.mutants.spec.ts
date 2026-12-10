import { resolveUpdateFailureReason, summariseUpdateError } from '@/utils/update-error-summary';

describe('summariseUpdateError mutant kills', () => {
  it('maps an HTTP 403 status code on its own to access denied', () => {
    expect(summariseUpdateError('request failed (HTTP code 403)')).toBe('Registry access denied');
  });

  it('maps an HTTP 401 status code on its own to authentication failed', () => {
    expect(summariseUpdateError('request failed (HTTP code 401)')).toBe(
      'Registry authentication failed',
    );
  });

  it('maps "signature verification" on its own to the signature label', () => {
    expect(summariseUpdateError('Signature verification error')).toBe(
      'Signature verification failed',
    );
  });

  it('maps "cosign" on its own to the signature label', () => {
    expect(summariseUpdateError('cosign exited with status 1')).toBe(
      'Signature verification failed',
    );
  });
});

describe('resolveUpdateFailureReason mutant kills', () => {
  it('returns a raw error of exactly 120 characters', () => {
    const raw = 'x'.repeat(120);
    expect(resolveUpdateFailureReason({ lastError: raw })).toBe(raw);
  });

  it('drops a raw error of 121 characters', () => {
    expect(resolveUpdateFailureReason({ lastError: 'x'.repeat(121) })).toBeUndefined();
  });

  it('returns undefined when stripping angle brackets leaves only whitespace', () => {
    expect(resolveUpdateFailureReason({ lastError: '< >' })).toBeUndefined();
  });

  it('keeps the stripped text of a raw error', () => {
    expect(resolveUpdateFailureReason({ lastError: 'a <b> c' })).toBe('a b c');
  });

  it('returns undefined for an empty or whitespace-only raw error', () => {
    expect(resolveUpdateFailureReason({ lastError: '' })).toBeUndefined();
    expect(resolveUpdateFailureReason({ lastError: '   ' })).toBeUndefined();
  });
});
