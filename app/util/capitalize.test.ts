import { describe, expect, test } from 'vitest';
import { capitalize } from './capitalize.js';

describe('capitalize', () => {
  test('upper-cases the first character of a lowercase word', () => {
    expect(capitalize('docker')).toBe('Docker');
  });

  test('lower-cases everything after the first character', () => {
    expect(capitalize('DOCKERCOMPOSE')).toBe('Dockercompose');
    expect(capitalize('gHcR')).toBe('Ghcr');
  });

  test('leaves an empty string empty', () => {
    expect(capitalize('')).toBe('');
  });

  test('keeps non-letter leading characters and only changes the first character', () => {
    expect(capitalize('1password')).toBe('1password');
    expect(capitalize('hello world')).toBe('Hello world');
  });

  test('handles a single character', () => {
    expect(capitalize('a')).toBe('A');
  });
});
