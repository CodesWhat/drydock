import { clearTokenCache, tokenizeJson } from '../../src/utils/json-tokenizer';

describe('tokenizeJson mutation guards', () => {
  afterEach(() => {
    clearTokenCache();
  });

  test('merges a run of whitespace into a single text token', () => {
    expect(tokenizeJson('  \n  ')).toEqual([{ text: '  \n  ', type: 'text' }]);
    expect(tokenizeJson('[ \n\t 1]')).toEqual([
      { text: '[', type: 'punctuation' },
      { text: ' \n\t ', type: 'text' },
      { text: '1', type: 'number' },
      { text: ']', type: 'punctuation' },
    ]);
  });

  test('does not end a string at an escaped quote', () => {
    expect(tokenizeJson('"a\\"b"')).toEqual([{ text: '"a\\"b"', type: 'string' }]);
  });

  test('ends a string at a quote preceded by an escaped backslash', () => {
    expect(tokenizeJson('"a\\\\" 1')).toEqual([
      { text: '"a\\\\"', type: 'string' },
      { text: ' ', type: 'text' },
      { text: '1', type: 'number' },
    ]);
  });

  test('counts an odd run of backslashes before a quote as an escape', () => {
    expect(tokenizeJson('"a\\\\\\"b"')).toEqual([{ text: '"a\\\\\\"b"', type: 'string' }]);
  });

  test('classifies a string followed by whitespace then a colon as a key', () => {
    expect(tokenizeJson('{"a"  \n: 1}')[1]).toEqual({ text: '"a"', type: 'key' });
  });

  test('treats a string at end of input as a string', () => {
    expect(tokenizeJson('"a"')).toEqual([{ text: '"a"', type: 'string' }]);
  });

  test('anchors the number match at the cursor', () => {
    expect(tokenizeJson('x1')).toEqual([
      { text: 'x', type: 'text' },
      { text: '1', type: 'number' },
    ]);
    expect(tokenizeJson('?-2.5e+3')).toEqual([
      { text: '?', type: 'text' },
      { text: '-2.5e+3', type: 'number' },
    ]);
  });

  test('returns the cached array for a repeated input', () => {
    const first = tokenizeJson('{"a": 1}');
    expect(tokenizeJson('{"a": 1}')).toBe(first);
  });

  test('keeps earlier entries cached while under the limit', () => {
    const first = tokenizeJson('[1]');
    tokenizeJson('[2]');
    expect(tokenizeJson('[1]')).toBe(first);
  });

  test('evicts only the oldest entry once the cache holds 500 inputs', () => {
    const arrays = Array.from({ length: 500 }, (_, index) => tokenizeJson(`[${index}]`));
    tokenizeJson('[500]');
    // Entry 1 is still cached (a read does not insert), entry 0 was evicted.
    expect(tokenizeJson('[1]')).toBe(arrays[1]);
    expect(tokenizeJson('[0]')).not.toBe(arrays[0]);
  });
});
