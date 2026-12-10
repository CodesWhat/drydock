const tagIndex = vi.hoisted(() => ({
  mockTransform: vi.fn(),
  realTransform: undefined as undefined | ((...args: unknown[]) => unknown),
}));
const { mockTransform } = tagIndex;

vi.mock('./index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./index.js')>();
  tagIndex.realTransform = actual.transform as (...args: unknown[]) => unknown;
  return { ...actual, transform: tagIndex.mockTransform };
});

import {
  classifyTagPrecision,
  getNumericTagShape,
  getNumericTagShapeFromTransformedTag,
  isTagPinned,
} from './precision.js';

const ROLLING_ALIASES = [
  'latest',
  'stable',
  'edge',
  'nightly',
  'canary',
  'rolling',
  'main',
  'master',
  'develop',
  'dev',
  'next',
  'beta',
  'alpha',
  'preview',
  'experimental',
  'test',
  'testing',
  'rc',
  'lts',
];

describe('tag/precision mutation guards', () => {
  beforeEach(() => {
    mockTransform.mockReset();
    mockTransform.mockImplementation((...args: unknown[]) => tagIndex.realTransform?.(...args));
  });

  describe('rolling aliases', () => {
    test.each(ROLLING_ALIASES)('%s followed by a numeric suffix stays floating', (alias) => {
      expect(isTagPinned(`${alias}-1.2.3`, undefined)).toBe(false);
      expect(isTagPinned(`${alias.toUpperCase()}_1.2.3`, undefined)).toBe(false);
      expect(isTagPinned(`${alias}.4`, undefined)).toBe(false);
    });

    test('a tag that only starts with an alias as part of a longer word is still pinned', () => {
      expect(isTagPinned('latest1.2.3', undefined)).toBe(true);
    });

    test('a tag with a leading separator is not treated as a rolling alias', () => {
      expect(isTagPinned('-1.2.3', undefined)).toBe(true);
    });
  });

  describe('transformed tag handling', () => {
    test('returns null when the transform yields a non-string value', () => {
      mockTransform.mockReturnValueOnce(undefined as never);
      expect(getNumericTagShape('1.2.3', undefined)).toBeNull();
    });

    test('isTagPinned is false when the transform yields a non-string value', () => {
      mockTransform.mockReturnValueOnce(42 as never);
      expect(isTagPinned('1.2.3', undefined)).toBe(false);
    });

    test('trims surrounding whitespace before extracting the shape', () => {
      mockTransform.mockReturnValueOnce('  v1.2.3 \t' as never);
      expect(getNumericTagShape('anything', undefined)).toEqual({
        prefix: 'v',
        numericSegments: ['1', '2', '3'],
        suffix: '',
      });
    });

    test('a whitespace-only transform result yields no shape and is not pinned', () => {
      mockTransform.mockReturnValueOnce('   ' as never);
      expect(getNumericTagShape('1.2.3', undefined)).toBeNull();
      mockTransform.mockReturnValueOnce('   ' as never);
      expect(isTagPinned('1.2.3', undefined)).toBe(false);
    });
  });

  describe('numeric segment scanning', () => {
    test('stops at a letter that sorts after the digits', () => {
      expect(getNumericTagShapeFromTransformedTag('1.2.3rc1')).toEqual({
        prefix: '',
        numericSegments: ['1', '2', '3'],
        suffix: 'rc1',
      });
      expect(getNumericTagShapeFromTransformedTag('7:9')).toEqual({
        prefix: '',
        numericSegments: ['7'],
        suffix: ':9',
      });
    });

    test('stops at a character that sorts before the digits', () => {
      expect(getNumericTagShapeFromTransformedTag('1/2')).toEqual({
        prefix: '',
        numericSegments: ['1'],
        suffix: '/2',
      });
    });

    test('keeps a dot that is not followed by a digit in the suffix', () => {
      expect(getNumericTagShapeFromTransformedTag('1.x')).toEqual({
        prefix: '',
        numericSegments: ['1'],
        suffix: '.x',
      });
      expect(getNumericTagShapeFromTransformedTag('1.2.')).toEqual({
        prefix: '',
        numericSegments: ['1', '2'],
        suffix: '.',
      });
    });

    test('does not continue the numeric run past a non-dot separator', () => {
      expect(getNumericTagShapeFromTransformedTag('1a2')).toEqual({
        prefix: '',
        numericSegments: ['1'],
        suffix: 'a2',
      });
      expect(getNumericTagShapeFromTransformedTag('1-2.3')).toEqual({
        prefix: '',
        numericSegments: ['1'],
        suffix: '-2.3',
      });
    });

    test('treats the boundary digits 0 and 9 as digits', () => {
      expect(getNumericTagShapeFromTransformedTag('0.9.0')).toEqual({
        prefix: '',
        numericSegments: ['0', '9', '0'],
        suffix: '',
      });
      expect(getNumericTagShapeFromTransformedTag('v9')).toEqual({
        prefix: 'v',
        numericSegments: ['9'],
        suffix: '',
      });
    });

    test('a dot-then-letter tag has fewer than three segments and stays floating', () => {
      expect(classifyTagPrecision('1.2.x', undefined, { major: 1 })).toBe('floating');
    });
  });

  describe('classifyTagPrecision guards', () => {
    test('a tag the semver parser rejected is floating even with three numeric segments', () => {
      expect(classifyTagPrecision('1.2.3', undefined, null)).toBe('floating');
    });

    test('a parsed tag without any numeric shape is floating', () => {
      expect(classifyTagPrecision('latest', undefined, { major: 1 })).toBe('floating');
    });
  });
});
