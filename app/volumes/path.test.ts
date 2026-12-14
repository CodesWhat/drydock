import { VolumeBrowserError } from './errors.js';
import { normalizeVolumePath } from './path.js';

function rejection(raw: unknown): VolumeBrowserError {
  try {
    normalizeVolumePath(raw);
  } catch (error) {
    return error as VolumeBrowserError;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be rejected`);
}

describe('normalizeVolumePath', () => {
  test('treats a missing or empty path as the volume root', () => {
    for (const raw of [undefined, '', '/']) {
      expect(normalizeVolumePath(raw)).toStrictEqual({
        relative: '/',
        absolute: '/v',
        name: '',
      });
    }
  });

  test('resolves a volume-relative path against /v', () => {
    expect(normalizeVolumePath('/sub/dir')).toStrictEqual({
      relative: '/sub/dir',
      absolute: '/v/sub/dir',
      name: 'dir',
    });
  });

  test('accepts a path without a leading slash and collapses dots and repeated slashes', () => {
    expect(normalizeVolumePath('sub//dir/./file.txt/')).toStrictEqual({
      relative: '/sub/dir/file.txt',
      absolute: '/v/sub/dir/file.txt',
      name: 'file.txt',
    });
  });

  test('treats an absolute-looking path as a path inside the volume, never the helper filesystem', () => {
    expect(normalizeVolumePath('/etc/passwd')).toMatchObject({
      absolute: '/v/etc/passwd',
    });
    expect(normalizeVolumePath('/v/data')).toMatchObject({ absolute: '/v/v/data' });
  });

  test('keeps a literal percent sequence that is not a traversal', () => {
    expect(normalizeVolumePath('/100%/%41')).toMatchObject({ relative: '/100%/%41' });
  });

  test.each([
    ['a bare ..', '..'],
    ['a leading ..', '../etc'],
    ['a nested ..', '/a/../../etc'],
    ['a trailing ..', '/a/..'],
  ])('rejects %s', (_label, raw) => {
    const error = rejection(raw);
    expect(error).toBeInstanceOf(VolumeBrowserError);
    expect(error.status).toBe(400);
    expect(error.reason).toBe('invalid-path');
  });

  test.each([
    ['an encoded ..', '%2e%2e/etc'],
    ['an upper-case encoded ..', '/a/%2E%2E/%2e%2E'],
    ['an encoded separator hiding a ..', '/a%2f..%2fb'],
  ])('rejects %s', (_label, raw) => {
    expect(rejection(raw).reason).toBe('invalid-path');
  });

  test.each([
    ['a raw NUL', '/a\0b'],
    ['an encoded NUL', '/a%00b'],
  ])('rejects %s', (_label, raw) => {
    expect(rejection(raw).reason).toBe('invalid-path');
  });

  test('rejects a value that is not a string', () => {
    expect(rejection(['/a', '/b']).reason).toBe('invalid-path');
    expect(rejection(42).reason).toBe('invalid-path');
  });

  test('rejects a path that is too long', () => {
    expect(rejection(`/${'a'.repeat(4096)}`).reason).toBe('invalid-path');
  });

  test('counts the leading slash the normalizer adds toward the length limit', () => {
    // 4096 characters without a slash normalize to 4097, which the same function
    // would refuse to take back.
    expect(rejection('a'.repeat(4096)).reason).toBe('invalid-path');
    expect(normalizeVolumePath(`/${'a'.repeat(4095)}`).relative).toHaveLength(4096);
    expect(normalizeVolumePath('a'.repeat(4095)).relative).toHaveLength(4096);
  });

  test('does not throw on a malformed percent sequence', () => {
    expect(normalizeVolumePath('/bad%zz')).toMatchObject({ relative: '/bad%zz' });
  });
});
