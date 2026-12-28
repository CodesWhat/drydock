import { formatInlineDigest, formatShortDigest, getDigestDelta } from '@/utils/digest-format';

describe('formatShortDigest', () => {
  it('truncates a sha256: digest to first 12 hex chars with ellipsis', () => {
    const full = 'sha256:bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12';
    expect(formatShortDigest(full)).toBe('sha256:bcf6335aabbb…');
  });

  it('truncates a digest without sha256: prefix to first 12 hex chars', () => {
    const hex = 'bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef12';
    expect(formatShortDigest(hex)).toBe('bcf6335aabbb…');
  });

  it('returns the input unchanged when hex part is exactly 12 chars', () => {
    expect(formatShortDigest('sha256:bcf6335aabbb')).toBe('sha256:bcf6335aabbb');
  });

  it('returns the input unchanged when hex part is shorter than 12 chars', () => {
    expect(formatShortDigest('sha256:short')).toBe('sha256:short');
  });

  it('returns the input unchanged when no prefix and shorter than 12 chars', () => {
    expect(formatShortDigest('abc123')).toBe('abc123');
  });

  it('handles a digest with exactly 12 hex chars (no prefix)', () => {
    expect(formatShortDigest('bcf6335aabbb')).toBe('bcf6335aabbb');
  });

  it('handles a 64-char hex (full sha256 without prefix)', () => {
    const hex = 'bcf6335aabbb1234567890abcdef1234567890abcdef1234567890abcdef1234';
    expect(formatShortDigest(hex)).toBe('bcf6335aabbb…');
  });
});

describe('formatInlineDigest', () => {
  const hex = ['bcf6335', 'aabbb12345'].join('') + '67890abcdef1234567890abcdef12';

  it('keeps the first 7 hex chars and drops the sha256: prefix', () => {
    expect(formatInlineDigest(`sha256:${hex}`)).toBe('bcf6335');
  });

  it('truncates an unprefixed digest to 7 hex chars', () => {
    expect(formatInlineDigest(hex)).toBe('bcf6335');
  });

  it('returns a short digest unchanged apart from the prefix', () => {
    expect(formatInlineDigest('sha256:abc')).toBe('abc');
  });
});

describe('getDigestDelta', () => {
  const from = `sha256:${['1111111', 'aaaaaaaaaa'].join('')}`;
  const to = `sha256:${['2222222', 'bbbbbbbbbb'].join('')}`;

  it('returns the short pair and the full digests for a digest-only update', () => {
    expect(getDigestDelta({ updateKind: 'digest', currentDigest: from, newDigest: to })).toEqual({
      from: '1111111',
      to: '2222222',
      fromFull: from,
      toFull: to,
    });
  });

  it.each([
    { updateKind: 'patch', currentDigest: from, newDigest: to },
    { updateKind: null, currentDigest: from, newDigest: to },
    { updateKind: 'digest', currentDigest: undefined, newDigest: to },
    { updateKind: 'digest', currentDigest: from, newDigest: undefined },
    { updateKind: 'digest', currentDigest: '', newDigest: to },
  ] as const)('returns null when the update is not a complete digest pair (%o)', (input) => {
    expect(getDigestDelta(input as any)).toBeNull();
  });
});
