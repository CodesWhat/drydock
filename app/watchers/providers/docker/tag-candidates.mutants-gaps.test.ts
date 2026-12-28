import { describe, expect, test, vi } from 'vitest';

import {
  filterBySegmentCount,
  getCurrentPrefix,
  getReleaseMaturityLookupCandidates,
  getTagCandidates,
  isPrereleaseSuffix,
} from './tag-candidates.js';

function createContainerForTag(tag: string, overrides: Record<string, unknown> = {}) {
  return {
    image: { name: 'library/app', tag: { value: tag, semver: true } },
    includeTags: undefined,
    excludeTags: undefined,
    transformTags: undefined,
    tagFamily: 'strict',
    ...overrides,
  } as any;
}

function createLog() {
  return { warn: vi.fn(), debug: vi.fn() };
}

describe('release maturity lookup with an invalid filter', () => {
  test('offers no tag when the include filter does not compile', () => {
    const container = createContainerForTag('1.2.3', { includeTags: '(' });

    expect(getReleaseMaturityLookupCandidates(container, ['1.2.4', '1.2.5'], createLog())).toEqual(
      [],
    );
  });

  test('offers no tag when the exclude filter does not compile', () => {
    const container = createContainerForTag('1.2.3', { excludeTags: '(' });

    expect(getReleaseMaturityLookupCandidates(container, ['1.2.4', '1.2.5'], createLog())).toEqual(
      [],
    );
  });

  test('still offers tags when both filters compile', () => {
    const container = createContainerForTag('1.2.3', { includeTags: '^1\\.', excludeTags: '5$' });

    expect(getReleaseMaturityLookupCandidates(container, ['1.2.4', '1.2.5'], createLog())).toEqual([
      { tag: '1.2.4', versionTag: '1.2.4' },
    ]);
  });
});

describe('getCurrentPrefix', () => {
  test.each([
    ['v1.2.3', 'v'],
    ['app-1.2.3', 'app-'],
    ['1.2.3', ''],
    ['latest', ''],
    ['', ''],
  ])('%s -> %j', (value, expected) => {
    expect(getCurrentPrefix(value)).toBe(expected);
  });
});

describe('isPrereleaseSuffix', () => {
  test.each(['-rc.1', 'rc', '-beta2', '_dev', '.next', '-snapshot', '-RC1'])(
    'accepts %s',
    (suffix) => {
      expect(isPrereleaseSuffix(suffix)).toBe(true);
    },
  );

  test.each(['', '-openvino', '-alpine3.19', '-rcx', '-1'])('rejects %j', (suffix) => {
    expect(isPrereleaseSuffix(suffix)).toBe(false);
  });
});

describe('suffix variants are compared by lower-cased template', () => {
  test('a suffix that differs only by a character with a shared upper-case form is a different variant', () => {
    // 'ſ' (U+017F) upper-cases to 'S' but lower-cases to itself, so only folding to lower case keeps it apart from 's'.
    const container = createContainerForTag('1.0.0-s');

    expect(filterBySegmentCount(['1.0.1-s', '1.0.1-ſ'], container)).toEqual(['1.0.1-s']);
  });
});

describe('release maturity prefix normalization', () => {
  test('only a bare v or V prefix is ignored when matching the running tag family', () => {
    const container = createContainerForTag('app-1.2.3');

    expect(
      getReleaseMaturityLookupCandidates(container, ['1.2.4', 'v1.2.5', 'V1.2.6'], createLog()),
    ).toEqual([]);
  });

  test.each([
    ['v1.2.3', ['1.2.4', 'V1.2.5', 'x1.2.6']],
    ['1.2.3', ['v1.2.4', 'V1.2.5', 'x1.2.6']],
  ])('treats v and V as the empty prefix for %s', (tag, tags) => {
    const container = createContainerForTag(tag);

    expect(
      getReleaseMaturityLookupCandidates(container, tags, createLog()).map((source) => source.tag),
    ).toEqual(tags.filter((candidate) => !candidate.startsWith('x')).reverse());
  });
});

describe('semver fallback ordering when numeric ordering ties', () => {
  test('ranks a bare release above its prerelease tags and orders prereleases by semver', () => {
    const container = createContainerForTag('latest', {
      image: { name: 'library/app', tag: { value: 'latest', semver: false } },
      includeTags: '.',
    });

    const result = getTagCandidates(
      container,
      ['1.0.0-beta', '1.0.0', '1.0.0-rc', '1.0.0-alpha'],
      createLog(),
    );

    expect(result.tags).toEqual(['1.0.0', '1.0.0-rc', '1.0.0-beta', '1.0.0-alpha']);
  });

  test('the comparator reports a positive result when the second tag outranks the first', () => {
    // Array.prototype.sort in V8 only distinguishes "less than zero", so a comparator that
    // collapses "b is greater" into a tie still sorts correctly. Capture the comparator and
    // pin its contract directly: positive when b outranks a, negative when a outranks b, 0 on a tie.
    type SortEntry = { tag: string };
    let comparator: ((a: SortEntry, b: SortEntry) => number) | undefined;
    let entries: SortEntry[] = [];
    const originalSort = Array.prototype.sort;
    const sortSpy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (
      this: unknown[],
      compareFn?: (a: any, b: any) => number,
    ) {
      if (compareFn && this.length > 0 && 'transformed' in (this[0] as object)) {
        comparator = compareFn;
        entries = [...(this as SortEntry[])];
      }
      return originalSort.call(this, compareFn);
    });
    try {
      const container = createContainerForTag('latest', {
        image: { name: 'library/app', tag: { value: 'latest', semver: false } },
        includeTags: '.',
      });
      getTagCandidates(container, ['1.0.0-alpha', '1.0.0-beta', '1.0.0'], createLog());
    } finally {
      sortSpy.mockRestore();
    }

    const entry = (tag: string) => entries.find((candidate) => candidate.tag === tag) as SortEntry;
    expect(comparator).toBeDefined();
    expect(comparator?.(entry('1.0.0-alpha'), entry('1.0.0-beta'))).toBe(1);
    expect(comparator?.(entry('1.0.0-beta'), entry('1.0.0-alpha'))).toBe(-1);
    expect(comparator?.(entry('1.0.0-beta'), entry('1.0.0-beta'))).toBe(0);
    expect(comparator?.(entry('1.0.0-beta'), entry('1.0.0'))).toBe(1);
  });

  test.each([
    ['ascending', ['1.0.0-alpha', '1.0.0-beta', '1.0.0-rc', '1.0.0']],
    ['scrambled', ['1.0.0-alpha', '1.0.0-rc', '1.0.0', '1.0.0-beta']],
    ['descending', ['1.0.0', '1.0.0-rc', '1.0.0-beta', '1.0.0-alpha']],
  ])('gives the same order when the input arrives %s', (_name, tags) => {
    const container = createContainerForTag('latest', {
      image: { name: 'library/app', tag: { value: 'latest', semver: false } },
      includeTags: '.',
    });

    const result = getTagCandidates(container, tags, createLog());

    expect(result.tags).toEqual(['1.0.0', '1.0.0-rc', '1.0.0-beta', '1.0.0-alpha']);
  });
});
