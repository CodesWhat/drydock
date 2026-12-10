import {
  getCanonicalContainerName,
  getSanitizedCanonicalContainerName,
  getSanitizedRawContainerName,
  getStaleSanitizedContainerNameCandidates,
} from './naming.js';

const ID = 'abcdef012345fedcba9876543210abcdef012345fedcba9876543210abcdef01';

describe('mqtt naming mutation guards', () => {
  test('tolerates a missing container', () => {
    expect(getCanonicalContainerName(undefined as never)).toBe('');
    expect(getCanonicalContainerName(null as never)).toBe('');
    expect(getSanitizedRawContainerName(undefined as never)).toBe('');
    expect(getStaleSanitizedContainerNameCandidates(undefined as never)).toEqual([]);
  });

  test('ignores a non-string or empty id when resolving the alias', () => {
    expect(getCanonicalContainerName({ id: 123, name: 'abcdef012345_app' })).toBe(
      'abcdef012345_app',
    );
    expect(getCanonicalContainerName({ id: '', name: 'abcdef012345_app' })).toBe(
      'abcdef012345_app',
    );
    expect(getStaleSanitizedContainerNameCandidates({ id: '', name: 'app' })).toEqual([]);
  });

  test('only treats a name as a recreated alias when the pattern anchors at the start', () => {
    expect(getCanonicalContainerName({ id: ID, name: 'prefix-abcdef012345_app' })).toBe(
      'prefix-abcdef012345_app',
    );
  });

  test('only treats a name as a recreated alias when the pattern reaches the end', () => {
    expect(getCanonicalContainerName({ id: ID, name: 'abcdef012345_app\nrest' })).toBe(
      'abcdef012345_app\nrest',
    );
  });

  test('strips a recreated alias prefix that matches the id, case-insensitively', () => {
    expect(getCanonicalContainerName({ id: ID, name: 'ABCDEF012345_app' })).toBe('app');
    expect(getCanonicalContainerName({ id: ID, name: '012345abcdef_app' })).toBe(
      '012345abcdef_app',
    );
  });

  test('sanitizes dots in the canonical and raw names', () => {
    expect(getSanitizedCanonicalContainerName({ id: ID, name: 'abcdef012345_my.app' })).toBe(
      'my-app',
    );
    expect(getSanitizedRawContainerName({ name: 'abcdef012345_my.app' })).toBe(
      'abcdef012345_my-app',
    );
  });

  describe('getStaleSanitizedContainerNameCandidates', () => {
    test('has no candidates for an empty name', () => {
      expect(getStaleSanitizedContainerNameCandidates({ id: ID, name: '' })).toEqual([]);
      expect(getStaleSanitizedContainerNameCandidates({ id: ID })).toEqual([]);
    });

    test('adds the raw name only when it differs from the canonical name', () => {
      expect(
        getStaleSanitizedContainerNameCandidates({ id: ID, name: 'abcdef012345_app' }),
      ).toEqual(['abcdef012345_app']);
      expect(getStaleSanitizedContainerNameCandidates({ id: 'short', name: 'app' })).toEqual([]);
    });

    test('keeps both the raw alias name and the lowercase legacy candidate', () => {
      expect(
        getStaleSanitizedContainerNameCandidates({ id: ID, name: 'ABCDEF012345_app' }),
      ).toEqual(['ABCDEF012345_app', 'abcdef012345_app']);
    });

    test('adds the legacy alias candidate for a plain name', () => {
      expect(getStaleSanitizedContainerNameCandidates({ id: ID, name: 'my.app' })).toEqual([
        'abcdef012345_my-app',
      ]);
    });

    test('adds no legacy candidate when the id prefix is not a 12-char hex string', () => {
      expect(getStaleSanitizedContainerNameCandidates({ id: 'abc', name: 'app' })).toEqual([]);
      expect(
        getStaleSanitizedContainerNameCandidates({ id: 'zzzzzzzzzzzzzzzz', name: 'app' }),
      ).toEqual([]);
    });

    test('adds only the legacy candidate when the name is not an alias of this id', () => {
      expect(
        getStaleSanitizedContainerNameCandidates({ id: ID, name: '000000000000_app' }),
      ).toEqual(['abcdef012345_000000000000_app']);
    });
  });
});
