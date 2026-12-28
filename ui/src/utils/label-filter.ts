/** The label filter as one string, for URLs and search suggestions: key, key=value or !key. */
export interface LabelFilter {
  key: string;
  match: 'exists' | 'equals' | 'missing';
  value: string;
}

export function formatLabelFilter(key: string, match: string, value: string): string {
  if (!key) return '';
  if (match === 'missing') return `!${key}`;
  return match === 'equals' ? `${key}=${value}` : key;
}

export function parseLabelFilter(query: string): LabelFilter {
  if (query.startsWith('!')) return { key: query.slice(1), match: 'missing', value: '' };
  const separator = query.indexOf('=');
  return separator < 0
    ? { key: query, match: 'exists', value: '' }
    : { key: query.slice(0, separator), match: 'equals', value: query.slice(separator + 1) };
}

export function labelFilterSuggestions(
  containers: readonly { labels?: Readonly<Record<string, unknown>> }[],
): string[] {
  const suggestions = new Set<string>();
  for (const container of containers) {
    for (const [key, value] of Object.entries(container.labels ?? {})) {
      suggestions.add(key);
      suggestions.add(`${key}=${String(value)}`);
    }
  }
  return [...suggestions].sort();
}
