import { formatLabelFilter, labelFilterSuggestions, parseLabelFilter } from '@/utils/label-filter';

describe('label filter query values', () => {
  it.each([
    [{ key: 'role', match: 'exists', value: '' }, 'role'],
    [{ key: 'role', match: 'equals', value: 'web' }, 'role=web'],
    [{ key: 'role', match: 'equals', value: 'a=b' }, 'role=a=b'],
    [{ key: 'role', match: 'equals', value: '' }, 'role='],
    [{ key: 'role', match: 'missing', value: '' }, '!role'],
    [{ key: 'a=b', match: 'exists', value: '' }, '"a=b"'],
    [{ key: 'a=b', match: 'equals', value: 'c=d' }, '"a=b"=c=d'],
    [{ key: '!role', match: 'exists', value: '' }, '"!role"'],
    [{ key: '!role', match: 'missing', value: '' }, '!"!role"'],
    [{ key: '!role', match: 'equals', value: '' }, '"!role"='],
    [{ key: '', match: 'exists', value: '' }, ''],
  ] as const)('round-trips %j as %s', (filter, query) => {
    expect(formatLabelFilter(filter.key, filter.match, filter.value)).toBe(query);
    if (query) expect(parseLabelFilter(query)).toEqual(filter);
  });

  it('keeps ordinary backslashes and handles quoted keys containing quotes and newlines', () => {
    const key = '=with "quotes", \\ and a newline\n';
    const value = 'a\nb';
    expect(parseLabelFilter(formatLabelFilter(key, 'equals', value))).toEqual({
      key,
      match: 'equals',
      value,
    });
    expect(parseLabelFilter('!a=b')).toEqual({ key: 'a=b', match: 'missing', value: '' });
    expect(parseLabelFilter('ordinary\\key')).toEqual({
      key: 'ordinary\\key',
      match: 'exists',
      value: '',
    });
  });

  it('reads literal quotes in older links when they do not form a quoted key', () => {
    expect(parseLabelFilter(String.raw`"a\q"`)).toEqual({
      key: String.raw`"a\q"`,
      match: 'exists',
      value: '',
    });
    expect(parseLabelFilter('!"a"=b')).toEqual({
      key: '"a"=b',
      match: 'missing',
      value: '',
    });
  });

  it('parses an empty value as no filter', () => {
    expect(parseLabelFilter('')).toEqual({ key: '', match: 'exists', value: '' });
  });
});

describe('labelFilterSuggestions', () => {
  it('offers every key and key=value once, keys first within a key', () => {
    expect(
      labelFilterSuggestions([
        { labels: { role: 'web', tier: '' } },
        { labels: { role: 'web' } },
        { labels: { role: 'db' } },
        {},
      ]),
    ).toEqual(['role', 'role=db', 'role=web', 'tier', 'tier=']);
  });
  it('keeps equality and existence suggestions separate when their keys contain delimiters', () => {
    const options = labelFilterSuggestions([{ labels: { 'a=b': 'c', a: 'b=c', '!a': 'b' } }]);
    expect(options.map(parseLabelFilter)).toEqual([
      { key: '!a', match: 'exists', value: '' },
      { key: '!a', match: 'equals', value: 'b' },
      { key: 'a=b', match: 'exists', value: '' },
      { key: 'a=b', match: 'equals', value: 'c' },
      { key: 'a', match: 'exists', value: '' },
      { key: 'a', match: 'equals', value: 'b=c' },
    ]);
  });
});
