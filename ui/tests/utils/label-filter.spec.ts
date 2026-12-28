import { formatLabelFilter, labelFilterSuggestions, parseLabelFilter } from '@/utils/label-filter';

describe('label filter query values', () => {
  it.each([
    [{ key: 'role', match: 'exists', value: '' }, 'role'],
    [{ key: 'role', match: 'equals', value: 'web' }, 'role=web'],
    [{ key: 'role', match: 'equals', value: 'a=b' }, 'role=a=b'],
    [{ key: 'role', match: 'equals', value: '' }, 'role='],
    [{ key: 'role', match: 'missing', value: '' }, '!role'],
    [{ key: '', match: 'exists', value: '' }, ''],
  ] as const)('round-trips %j as %s', (filter, query) => {
    expect(formatLabelFilter(filter.key, filter.match, filter.value)).toBe(query);
    if (query) expect(parseLabelFilter(query)).toEqual(filter);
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
});
