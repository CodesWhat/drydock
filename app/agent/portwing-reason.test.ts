import { describePortwingReason, readPortwingReason } from './portwing-reason.js';

describe('readPortwingReason', () => {
  test('reads the header from a headers object, a response and an axios error', () => {
    expect(readPortwingReason({ 'x-portwing-reason': 'signature-locked' })).toBe(
      'signature-locked',
    );
    expect(readPortwingReason({ headers: { 'x-portwing-reason': 'audience-mismatch' } })).toBe(
      'audience-mismatch',
    );
    expect(
      readPortwingReason({ response: { headers: { 'x-portwing-reason': 'state-not-writable' } } }),
    ).toBe('state-not-writable');
  });

  test('takes the first value of a repeated header', () => {
    expect(readPortwingReason({ 'x-portwing-reason': ['signature-locked', 'other'] })).toBe(
      'signature-locked',
    );
  });

  test('ignores anything that is not a short lowercase slug', () => {
    expect(readPortwingReason({ 'x-portwing-reason': 'Not A Slug\nforged' })).toBeUndefined();
    expect(readPortwingReason({ 'x-portwing-reason': 'a'.repeat(65) })).toBeUndefined();
    expect(readPortwingReason({ 'x-portwing-reason': '  ' })).toBeUndefined();
    expect(readPortwingReason({ 'x-portwing-reason': 42 })).toBeUndefined();
    expect(readPortwingReason({ 'x-portwing-reason': [] })).toBeUndefined();
  });

  test('returns undefined when there is nothing to read', () => {
    expect(readPortwingReason(undefined)).toBeUndefined();
    expect(readPortwingReason('x')).toBeUndefined();
    expect(readPortwingReason({})).toBeUndefined();
    expect(readPortwingReason({ response: {} })).toBeUndefined();
    expect(readPortwingReason({ headers: 'x-portwing-reason: signature-locked' })).toBeUndefined();
  });
});

describe('describePortwingReason', () => {
  test.each([
    'audience-mismatch',
    'signature-locked',
    'signature-version-too-low',
    'agent-id-not-persistent',
    'agent-id-not-v3-compatible',
    'state-not-writable',
  ])('explains %s', (reason) => {
    const text = describePortwingReason(reason);
    expect(text.startsWith(`${reason}: `)).toBe(true);
    expect(text.length).toBeGreaterThan(reason.length + 20);
  });

  test('puts the real key ID into the lock-clearing command', () => {
    expect(describePortwingReason('signature-locked', { keyId: 'deadbeefcafef00d' })).toContain(
      'portwing signature-lock clear deadbeefcafef00d',
    );
    expect(describePortwingReason('signature-locked')).toContain('<keyID>');
  });

  test('passes an unknown reason through bare, including an inherited property name', () => {
    expect(describePortwingReason('brand-new-reason')).toBe('brand-new-reason');
    expect(describePortwingReason('constructor')).toBe('constructor');
  });
});
