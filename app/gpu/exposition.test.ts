import { EXPOSITION_LIMITS, ExpositionLimitError, parseExposition } from './exposition.js';

describe('parseExposition', () => {
  test('reads samples with and without labels', () => {
    expect(parseExposition('up 1\nfoo{a="x",b="y"} 2.5\n')).toEqual([
      { name: 'up', labels: {}, value: 1 },
      { name: 'foo', labels: { a: 'x', b: 'y' }, value: 2.5 },
    ]);
  });

  test('unescapes label values and keeps braces, commas and spaces inside them', () => {
    const [sample] = parseExposition('m{a="q\\"b\\\\s\\nn",b="},{ x=\\t"} 1');
    expect(sample.labels).toEqual({ a: 'q"b\\s\nn', b: '},{ x=\\t' });
  });

  test('tolerates spaces, a trailing comma, empty braces and CRLF', () => {
    expect(parseExposition('  m { a = "1" , } 3 \r\nn{} 4\r\n')).toEqual([
      { name: 'm', labels: { a: '1' }, value: 3 },
      { name: 'n', labels: {}, value: 4 },
    ]);
  });

  test('reads the special values', () => {
    const values = parseExposition('a NaN\nb +Inf\nc -Inf\nd Inf\ne -1.5e+3\nf .5\ng 7.\n').map(
      (sample) => sample.value,
    );
    expect(values).toEqual([
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      -1500,
      0.5,
      7,
    ]);
  });

  test('accepts timestamps and OpenMetrics exemplars', () => {
    expect(
      parseExposition('a 1 1700000000000\nb 2 1700000000.5\nc 3 # {trace_id="x"} 1\n').map(
        (sample) => sample.value,
      ),
    ).toEqual([1, 2, 3]);
  });

  test('skips comments and stops at # EOF', () => {
    expect(parseExposition('# HELP a x\n# TYPE a gauge\na 1\n\n# EOF\nb 2\n')).toEqual([
      { name: 'a', labels: {}, value: 1 },
    ]);
  });

  test.each([
    '<html><body>nope</body></html>',
    'name',
    'name{a="1" 2',
    'name{a="1} 2',
    'name{a=1} 2',
    'name{a} 2',
    'name{="1"} 2',
    'name{a="1"b="2"} 2',
    'name abc',
    'name 1 later',
    'name 1 2 3',
    'name{a="1"}2',
    '1name 2',
    '{__name__="x"} 1',
    'name{a="1\\',
  ])('skips the malformed line %s', (line) => {
    expect(parseExposition(`${line}\nok 1\n`)).toEqual([{ name: 'ok', labels: {}, value: 1 }]);
  });

  test('keeps only the metric names asked for', () => {
    expect(parseExposition('a 1\nwanted{x="1"} 2\n', (name) => name === 'wanted')).toEqual([
      { name: 'wanted', labels: { x: '1' }, value: 2 },
    ]);
  });

  test('does not let a label named __proto__ touch the prototype', () => {
    const [sample] = parseExposition('a{__proto__="x",constructor="y"} 1');
    expect(Object.getPrototypeOf(sample.labels)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(sample.labels, '__proto__')?.value).toBe('x');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  test.each([
    ['lines', 'a 1\na 1\na 1', { lines: 2 }],
    ['line length', `a{b="${'x'.repeat(50)}"} 1`, { lineLength: 20 }],
    ['labels', 'a{b="1",c="2"} 1', { labels: 1 }],
    ['series', 'a 1\na 2', { series: 1 }],
  ])('refuses input over the %s cap', (_name, text, limits) => {
    expect(() => parseExposition(text, undefined, { ...EXPOSITION_LIMITS, ...limits })).toThrow(
      ExpositionLimitError,
    );
  });

  test('stays linear on a large hostile body', () => {
    const line = `a{b="${'\\\\'.repeat(4000)}"} 1${' '.repeat(4000)}x`;
    const started = performance.now();
    parseExposition(Array.from({ length: 500 }, () => line).join('\n'));
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
