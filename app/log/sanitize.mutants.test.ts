import { describe, expect, test } from 'vitest';
import { sanitizeLogParam } from './sanitize.js';

describe('sanitizeLogParam length limit', () => {
  test('keeps a value exactly at the limit untouched', () => {
    expect(sanitizeLogParam('abcde', 5)).toBe('abcde');
  });

  test('truncates a value one character over the limit with an ellipsis', () => {
    expect(sanitizeLogParam('abcdef', 5)).toBe('abcde...');
  });

  test('measures the limit after stripping control characters', () => {
    expect(sanitizeLogParam('ab\x1b[31mcde\n', 5)).toBe('abcde');
  });
});
