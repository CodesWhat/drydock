import { isTagSkipped } from './skip-scope.js';

describe('isTagSkipped with several line entries', () => {
  test('any matching line entry skips the tag, not only all of them', () => {
    expect(isTagSkipped('2.0.0', ['major:1', 'major:2'], undefined)).toBe(true);
    expect(isTagSkipped('1.4.0', ['minor:1.3', 'minor:1.4'], undefined)).toBe(true);
  });

  test('a tag outside every line entry is not skipped', () => {
    expect(isTagSkipped('3.0.0', ['major:1', 'major:2'], undefined)).toBe(false);
  });
});
