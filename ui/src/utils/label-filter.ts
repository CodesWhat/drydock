/** A label filter for URLs and search suggestions. Keys containing delimiters are quoted. */
export interface LabelFilter {
  key: string;
  match: 'exists' | 'equals' | 'missing';
  value: string;
}

export function formatLabelFilter(key: string, match: string, value: string): string {
  if (!key) return '';
  const labelKey = /^[!"]|=/u.test(key) ? JSON.stringify(key) : key;
  if (match === 'missing') return `!${labelKey}`;
  return match === 'equals' ? `${labelKey}=${value}` : labelKey;
}

export function parseLabelFilter(query: string): LabelFilter {
  const missing = query.startsWith('!');
  const expression = missing ? query.slice(1) : query;
  const quoted = /^("(?:[^"\\]|\\.)*")(?:=(.*))?$/su.exec(expression);
  if (quoted && (!missing || quoted[2] === undefined)) {
    try {
      const key = JSON.parse(quoted[1]!) as string;
      if (missing) return { key, match: 'missing', value: '' };
      return quoted[2] === undefined
        ? { key, match: 'exists', value: '' }
        : { key, match: 'equals', value: quoted[2] };
    } catch {
      // Older links can contain literal quotes or backslashes.
    }
  }
  if (missing) return { key: expression, match: 'missing', value: '' };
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
      suggestions.add(formatLabelFilter(key, 'exists', ''));
      suggestions.add(formatLabelFilter(key, 'equals', String(value)));
    }
  }
  return [...suggestions].sort();
}
