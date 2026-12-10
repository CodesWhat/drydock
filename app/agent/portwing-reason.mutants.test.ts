import { describePortwingReason, readPortwingReason } from './portwing-reason.js';

const read = (value: unknown) => readPortwingReason({ 'x-portwing-reason': value });

describe('portwing-reason mutants', () => {
  describe('slug validation', () => {
    test.each(['abc', 'a', '0', 'a1-b2', 'a-b-c', 'signature-locked'])('accepts %s', (slug) => {
      expect(read(slug)).toBe(slug);
    });

    test.each([
      ['an inner space', 'x y'],
      ['a leading uppercase word', 'Bad-slug'],
      ['uppercase inside', 'abC'],
      ['a trailing uppercase word', 'ok-Bad'],
      ['a leading hyphen', '-abc'],
      ['a trailing hyphen', 'abc-'],
      ['a double hyphen', 'a--b'],
      ['an underscore', 'a_b'],
      ['a dot', 'a.b'],
      ['an inner newline', 'abc\ndef'],
      ['an inner tab', 'abc\tdef'],
      ['a leading junk prefix', '!abc'],
      ['a trailing junk suffix', 'abc!'],
    ])('rejects %s', (_label, value) => {
      expect(read(value)).toBeUndefined();
    });

    test('accepts exactly 64 characters and rejects 65', () => {
      expect(read('a'.repeat(64))).toBe('a'.repeat(64));
      expect(read('a'.repeat(65))).toBeUndefined();
      expect(read(`${'ab-'.repeat(21)}a`)).toBe(`${'ab-'.repeat(21)}a`);
    });

    test('trims surrounding whitespace before validating and returns the trimmed slug', () => {
      expect(read('  signature-locked \n')).toBe('signature-locked');
      expect(read('\tabc')).toBe('abc');
    });

    test('measures the length after trimming', () => {
      expect(read(`  ${'a'.repeat(64)}  `)).toBe('a'.repeat(64));
    });

    test('an empty string is not a reason', () => {
      expect(read('')).toBeUndefined();
      expect(read('   ')).toBeUndefined();
    });
  });

  describe('header sources', () => {
    test('null is not a carrier', () => {
      expect(readPortwingReason(null)).toBeUndefined();
    });

    test('a headers property takes precedence over the response headers and the object itself', () => {
      expect(
        readPortwingReason({
          headers: { 'x-portwing-reason': 'from-headers' },
          response: { headers: { 'x-portwing-reason': 'from-response' } },
          'x-portwing-reason': 'from-self',
        }),
      ).toBe('from-headers');
      expect(
        readPortwingReason({
          response: { headers: { 'x-portwing-reason': 'from-response' } },
          'x-portwing-reason': 'from-self',
        }),
      ).toBe('from-response');
    });

    test('a non-object headers value yields nothing even beside a valid self header', () => {
      expect(
        readPortwingReason({ headers: 'x', 'x-portwing-reason': 'from-self' }),
      ).toBeUndefined();
      expect(readPortwingReason({ headers: 5 })).toBeUndefined();
      expect(readPortwingReason({ headers: false })).toBeUndefined();
    });

    test('only the first element of a repeated header is considered', () => {
      expect(read(['Bad Value', 'good-value'])).toBeUndefined();
      expect(read([' first ', 'second'])).toBe('first');
    });

    test('a non-string first value is ignored', () => {
      expect(read([5, 'abc'])).toBeUndefined();
      expect(read(null)).toBeUndefined();
      expect(read({ toString: () => 'abc' })).toBeUndefined();
    });
  });

  describe('describePortwingReason', () => {
    test('an unknown reason is returned bare', () => {
      expect(describePortwingReason('something-new')).toBe('something-new');
    });

    test('names inherited from Object.prototype are not hints', () => {
      expect(describePortwingReason('constructor')).toBe('constructor');
      expect(describePortwingReason('toString')).toBe('toString');
      expect(describePortwingReason('__proto__')).toBe('__proto__');
    });

    test('substitutes the key id into the lock-clearing command, with a placeholder when absent', () => {
      expect(describePortwingReason('signature-locked', { keyId: 'key-1' })).toContain(
        'portwing signature-lock clear key-1"',
      );
      expect(describePortwingReason('signature-locked')).toContain(
        'portwing signature-lock clear <keyID>"',
      );
    });
  });
});
