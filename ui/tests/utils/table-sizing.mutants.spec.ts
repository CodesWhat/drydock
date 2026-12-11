import {
  normalizeTableColumnSizing,
  parsePixelSize,
  responsiveAutoHiddenColumns,
} from '@/utils/table-sizing';

const flexOf = (width: string) => normalizeTableColumnSizing({ key: 'c', width }).flex;

describe('parsePixelSize', () => {
  it('trims surrounding whitespace', () => {
    expect(parsePixelSize('  120px  ')).toBe(120);
  });

  it('keeps every decimal digit', () => {
    expect(parsePixelSize('12.5px')).toBe(12.5);
    expect(parsePixelSize('12.55px')).toBe(12.55);
  });

  it('requires the whole value to be a pixel length', () => {
    expect(parsePixelSize('abc12px')).toBeNull();
    expect(parsePixelSize('12pxx')).toBeNull();
    expect(parsePixelSize('12px extra')).toBeNull();
    expect(parsePixelSize('12.px')).toBeNull();
    expect(parsePixelSize('12.ax px')).toBeNull();
  });

  it('rejects empty, undefined and non-finite values', () => {
    expect(parsePixelSize(undefined)).toBeNull();
    expect(parsePixelSize('')).toBeNull();
    expect(parsePixelSize(`${'9'.repeat(400)}px`)).toBeNull();
  });
});

describe('legacy percentage widths', () => {
  it('trims surrounding whitespace', () => {
    expect(flexOf(' 25% ')).toBe(0.25);
    expect(flexOf(' 100% ')).toBe(1);
  });

  it('treats 99% and 100% as a full fill weight of 1', () => {
    expect(flexOf('99%')).toBe(1);
    expect(flexOf('100%')).toBe(1);
  });

  it('keeps every decimal digit', () => {
    expect(flexOf('12.5%')).toBe(0.125);
    expect(flexOf('12.55%')).toBe(0.1255);
  });

  it('requires the whole value to be a percentage', () => {
    expect(flexOf('x25%')).toBe(0);
    expect(flexOf('25%x')).toBe(0);
    expect(flexOf('25% extra')).toBe(0);
    expect(flexOf('12.%')).toBe(0);
  });

  it('ignores missing, zero and non-finite percentages', () => {
    expect(normalizeTableColumnSizing({ key: 'c' }).flex).toBe(0);
    expect(flexOf('')).toBe(0);
    expect(flexOf('0%')).toBe(0);
    expect(flexOf(`${'9'.repeat(400)}%`)).toBe(0);
  });
});

describe('normalizeTableColumnSizing numeric inputs', () => {
  it('falls back to the data defaults for non-positive or non-finite sizes', () => {
    const defaults = { size: 160, minSize: 72, maxSize: 720 };
    for (const size of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '50' as unknown as number]) {
      expect(normalizeTableColumnSizing({ key: 'c', size })).toMatchObject(defaults);
    }
  });

  it('falls back to the default min for non-positive or non-finite minSize', () => {
    for (const minSize of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '9' as unknown as number]) {
      expect(normalizeTableColumnSizing({ key: 'c', minSize }).minSize).toBe(72);
    }
  });

  it('falls back to the default max for non-positive or non-finite maxSize', () => {
    for (const maxSize of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '9' as unknown as number]) {
      expect(normalizeTableColumnSizing({ key: 'c', maxSize }).maxSize).toBe(720);
    }
  });

  it('falls back to the legacy percentage when flex is not a positive finite number', () => {
    for (const flex of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2' as unknown as number]) {
      expect(normalizeTableColumnSizing({ key: 'c', flex, width: '50%' }).flex).toBe(0.5);
    }
  });

  it('uses a positive explicit flex over the legacy percentage', () => {
    expect(normalizeTableColumnSizing({ key: 'c', flex: 3, width: '50%' }).flex).toBe(3);
  });

  it('defaults priority to 0 unless it is a finite number', () => {
    for (const priority of [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '3' as unknown as number,
    ]) {
      expect(normalizeTableColumnSizing({ key: 'c', priority }).priority).toBe(0);
    }
    expect(normalizeTableColumnSizing({ key: 'c', priority: 4 }).priority).toBe(4);
    expect(normalizeTableColumnSizing({ key: 'c', priority: -2 }).priority).toBe(-2);
    expect(normalizeTableColumnSizing({ key: 'c', priority: 0 }).priority).toBe(0);
  });

  it('picks the autoSize from flex only when none is given', () => {
    expect(normalizeTableColumnSizing({ key: 'c' }).autoSize).toBe('content');
    expect(normalizeTableColumnSizing({ key: 'c', flex: 0 }).autoSize).toBe('content');
    expect(normalizeTableColumnSizing({ key: 'c', flex: 1 }).autoSize).toBe('fill');
    expect(normalizeTableColumnSizing({ key: 'c', flex: 0.25 }).autoSize).toBe('fill');
    expect(normalizeTableColumnSizing({ key: 'c', flex: 1, autoSize: 'fixed' }).autoSize).toBe(
      'fixed',
    );
  });
});

describe('responsiveAutoHiddenColumns', () => {
  const columns = [
    { key: 'name', minSize: 100, required: true },
    { key: 'a', minSize: 100, priority: 1 },
    { key: 'b', minSize: 100, priority: 2 },
  ];

  it('hides nothing when the width is missing, zero or negative', () => {
    expect(responsiveAutoHiddenColumns(columns, undefined)).toEqual([]);
    expect(responsiveAutoHiddenColumns(columns, 0)).toEqual([]);
    expect(responsiveAutoHiddenColumns(columns, -100)).toEqual([]);
  });

  it('keeps every column when the minimum footprint exactly equals the budget', () => {
    expect(responsiveAutoHiddenColumns(columns, 300)).toEqual([]);
    expect(responsiveAutoHiddenColumns(columns, 340, 40)).toEqual([]);
  });

  it('drops the highest priority number first until the footprint fits', () => {
    expect(responsiveAutoHiddenColumns(columns, 299).map((c) => c.key)).toEqual(['b']);
    expect(responsiveAutoHiddenColumns(columns, 199).map((c) => c.key)).toEqual(['b', 'a']);
    expect(responsiveAutoHiddenColumns(columns, 200).map((c) => c.key)).toEqual(['b']);
  });

  it('reserves room for the actions column', () => {
    expect(responsiveAutoHiddenColumns(columns, 300, 1).map((c) => c.key)).toEqual(['b']);
  });

  it('never drops required columns or columns without a positive priority', () => {
    expect(responsiveAutoHiddenColumns(columns, 50)).toHaveLength(2);
    expect(
      responsiveAutoHiddenColumns(
        [
          { key: 'x', minSize: 100, priority: 0 },
          { key: 'y', minSize: 100, priority: -1 },
          { key: 'z', minSize: 100, priority: 3, required: true },
        ],
        10,
      ),
    ).toEqual([]);
  });
});

describe('normalizeTableColumnSizing finite guards', () => {
  it('treats a 99% legacy width as a full fill', () => {
    expect(flexOf('99%')).toBe(1);
    expect(flexOf('50%')).toBe(0.5);
  });

  it('gives a whitespace-only legacy width no flex', () => {
    expect(flexOf('   ')).toBe(0);
  });

  it('ignores a legacy percentage too large to be finite', () => {
    expect(flexOf(`${'9'.repeat(400)}%`)).toBe(0);
  });

  it('ignores non-finite explicit sizes, flex and priority', () => {
    const normalized = normalizeTableColumnSizing({
      key: 'c',
      size: Number.POSITIVE_INFINITY,
      flex: Number.POSITIVE_INFINITY,
      priority: Number.POSITIVE_INFINITY,
    });
    expect(normalized.size).toBe(160);
    expect(normalized.flex).toBe(0);
    expect(normalized.priority).toBe(0);
    expect(normalizeTableColumnSizing({ key: 'c', priority: Number.NaN }).priority).toBe(0);
  });
});
