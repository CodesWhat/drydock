import type { VolumeBrowserError } from './errors.js';
import { normalizeVolumePath } from './path.js';

function rejection(raw: unknown): VolumeBrowserError {
  try {
    normalizeVolumePath(raw);
  } catch (error) {
    return error as VolumeBrowserError;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be rejected`);
}

describe('normalizeVolumePath refusals', () => {
  test('words the non-string refusal', () => {
    const error = rejection(42);

    expect(error.status).toBe(400);
    expect(error.reason).toBe('invalid-path');
    expect(error.message).toBe('path must be a single string');
  });

  test('words the NUL refusal', () => {
    expect(rejection('/a\0b').message).toBe('path must not contain NUL bytes');
    expect(rejection('/a%00b').message).toBe('path must not contain NUL bytes');
  });

  test('words the traversal refusal', () => {
    expect(rejection('/a/../b').message).toBe('path must not contain .. segments');
    expect(rejection('/a/%2e%2e/b').message).toBe('path must not contain .. segments');
  });

  test('refuses a raw value over 4096 characters even when it collapses to a short path', () => {
    const error = rejection('/'.repeat(5000));

    expect(error.status).toBe(400);
    expect(error.message).toBe('path must be at most 4096 characters');
  });

  test('refuses a normalised path over 4096 characters that the raw value fits under', () => {
    // 4096 raw characters become 4097 once the leading slash is added.
    const error = rejection('a'.repeat(4096));

    expect(error.message).toBe('path must be at most 4096 characters');
  });

  test('accepts a path whose normalised form is exactly 4096 characters', () => {
    const relative = `/${'a'.repeat(4095)}`;

    expect(normalizeVolumePath(relative).relative).toBe(relative);
  });
});
