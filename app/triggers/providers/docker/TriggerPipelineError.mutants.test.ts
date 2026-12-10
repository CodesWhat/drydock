import { describe, expect, test } from 'vitest';
import TriggerPipelineError from './TriggerPipelineError.js';

describe('TriggerPipelineError mutants', () => {
  describe('isTriggerPipelineError', () => {
    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a plain Error', new Error('x')],
      [
        'a named error with no code',
        Object.assign(new Error('x'), { name: 'TriggerPipelineError' }),
      ],
      [
        'a named error with a numeric code',
        Object.assign(new Error('x'), { name: 'TriggerPipelineError', code: 7 }),
      ],
      ['a coded error with another name', Object.assign(new Error('x'), { code: 'c' })],
    ])('is false for %s', (_label, value) => {
      expect(TriggerPipelineError.isTriggerPipelineError(value)).toBe(false);
    });

    test('is true for a real pipeline error', () => {
      expect(TriggerPipelineError.isTriggerPipelineError(new TriggerPipelineError('c', 'm'))).toBe(
        true,
      );
    });
  });

  describe('fromUnknown', () => {
    test('returns an existing pipeline error untouched', () => {
      const original = new TriggerPipelineError('c', 'm');
      expect(TriggerPipelineError.fromUnknown(original, 'other', 'other')).toBe(original);
    });

    test('wraps null without throwing and uses the supplied message', () => {
      const wrapped = TriggerPipelineError.fromUnknown(null, 'wrap-code', 'wrap message');
      expect(wrapped).toBeInstanceOf(TriggerPipelineError);
      expect(wrapped.code).toBe('wrap-code');
      expect(wrapped.message).toBe('wrap message');
      expect(wrapped.cause).toBeNull();
    });

    test('wraps undefined without throwing', () => {
      const wrapped = TriggerPipelineError.fromUnknown(undefined, 'wrap-code', 'wrap message');
      expect(wrapped.message).toBe('wrap message');
    });

    test('prefers the wrapped error message and keeps it as the cause', () => {
      const cause = new Error('inner failure');
      const wrapped = TriggerPipelineError.fromUnknown(cause, 'wrap-code', 'wrap message', {
        source: 'src',
      });
      expect(wrapped.message).toBe('inner failure');
      expect(wrapped.source).toBe('src');
      expect(wrapped.cause).toBe(cause);
    });

    test('a blank error message falls back to the supplied message', () => {
      expect(
        TriggerPipelineError.fromUnknown(new Error('   '), 'wrap-code', 'wrap message').message,
      ).toBe('wrap message');
      expect(
        TriggerPipelineError.fromUnknown({ message: '' }, 'wrap-code', 'wrap message').message,
      ).toBe('wrap message');
    });

    test('a non-string error message falls back to the supplied message', () => {
      expect(
        TriggerPipelineError.fromUnknown({ message: 42 }, 'wrap-code', 'wrap message').message,
      ).toBe('wrap message');
    });

    test('falls back to the code when neither message is usable', () => {
      expect(TriggerPipelineError.fromUnknown({}, 'wrap-code', '   ').message).toBe('wrap-code');
      expect(TriggerPipelineError.fromUnknown({}, 'wrap-code', undefined).message).toBe(
        'wrap-code',
      );
      expect(TriggerPipelineError.fromUnknown({}, 'wrap-code', 12).message).toBe('wrap-code');
    });

    test('keeps the original error message untrimmed', () => {
      expect(
        TriggerPipelineError.fromUnknown({ message: ' padded ' }, 'wrap-code', 'm').message,
      ).toBe(' padded ');
    });
  });
});
