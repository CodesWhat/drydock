import { describe, expect, test } from 'vitest';
import { normalizeScanConcurrency } from './scan-concurrency.js';

describe('normalizeScanConcurrency', () => {
  test.each([
    [1, 1],
    [4, 4],
    [2.9, 2],
    ['3', 3],
    [0, 1],
    [-5, 1],
    [Number.NaN, 1],
    [undefined, 1],
    ['abc', 1],
  ])('maps %j to %i', (input, expected) => {
    expect(normalizeScanConcurrency(input)).toBe(expected);
  });
});
