import { suggest } from './suggest.js';

function container(tagValue: unknown, extra: Record<string, unknown> = {}) {
  return { image: { tag: { value: tagValue } }, ...extra } as never;
}

describe('suggest mutants', () => {
  test('excludeTags removes matching tags from the suggestion pool', () => {
    expect(suggest(container('latest', { excludeTags: '^2\\.' }), ['1.0.0', '2.0.0'])).toBe(
      '1.0.0',
    );
  });

  test('includeTags and excludeTags apply together', () => {
    expect(
      suggest(container('latest', { includeTags: '^\\d', excludeTags: '-rc' }), [
        '3.0.0-rc1',
        '2.0.0',
        'edge',
        '1.0.0',
      ]),
    ).toBe('2.0.0');
  });

  test('an invalid excludeTags pattern is reported and ignored', () => {
    const warn = vi.fn();
    expect(suggest(container('latest', { excludeTags: '(' }), ['1.0.0', '2.0.0'], { warn })).toBe(
      '2.0.0',
    );
    expect(warn).toHaveBeenCalled();
  });

  test('a pinned tag gets no suggestion even when it differs only by case or padding', () => {
    expect(suggest(container('1.2.3'), ['9.9.9'])).toBeNull();
    expect(suggest(container(' LATEST '), ['9.9.9'])).toBe('9.9.9');
    expect(suggest(container('   '), ['9.9.9'])).toBe('9.9.9');
    expect(suggest(container(''), ['9.9.9'])).toBe('9.9.9');
  });

  test('a container with no tag value is treated as untagged', () => {
    expect(suggest({ image: { tag: {} } } as never, ['1.0.0'])).toBe('1.0.0');
    expect(suggest({ image: {} } as never, ['1.0.0'])).toBe('1.0.0');
    expect(suggest({} as never, ['1.0.0'])).toBe('1.0.0');
  });
});
