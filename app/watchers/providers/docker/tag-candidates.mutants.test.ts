import { describe, expect, test, vi } from 'vitest';

import {
  filterBySegmentCount,
  getReleaseMaturityLookupCandidates,
  getTagCandidates,
} from './tag-candidates.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      name: 'library/app',
      tag: {
        value: '1.0.0',
        semver: true,
      },
    },
    includeTags: undefined,
    excludeTags: undefined,
    transformTags: undefined,
    tagFamily: 'strict',
    ...overrides,
  } as any;
}

function createContainerForTag(tag: string, overrides: Record<string, unknown> = {}) {
  return createContainer({
    image: { name: 'library/app', tag: { value: tag, semver: true } },
    ...overrides,
  });
}

function createPinnedContainer(tag: string, overrides: Record<string, unknown> = {}) {
  return createContainer({
    image: {
      name: 'library/app',
      tag: { value: tag, semver: true, tagPrecision: 'specific' },
      digest: { watch: true },
    },
    ...overrides,
  });
}

function createLog() {
  return { warn: vi.fn(), debug: vi.fn() };
}

function warnings(log: ReturnType<typeof createLog>) {
  return log.warn.mock.calls.map(([message]) => message);
}

describe('include/exclude filters', () => {
  test('names every running-version variable the include filter cannot resolve', () => {
    const log = createLog();
    const container = createContainer({
      image: { name: 'library/app', tag: { value: 'latest', semver: false } },
      includeTags: '^${major}\\.${minor}\\.',
    });

    const result = getTagCandidates(container, ['1.2.3', '2.0.0'], log);

    expect(result.tags).toEqual([]);
    expect(warnings(log)).toContain(
      'dd.tag.include "^${major}\\.${minor}\\." uses ${major}, ${minor}, which the running tag "latest" cannot supply. No candidates are offered from this filter.',
    );
  });

  test('an unresolvable include variable offers nothing and does not start include recovery', () => {
    const log = createLog();
    const container = createContainerForTag('1.0.0', { includeTags: '^${flavor}$' });

    const result = getTagCandidates(container, ['1.0.1', '1.0.2'], log);

    expect(result).toEqual({ tags: [], noUpdateReason: undefined });
    expect(warnings(log)).toEqual([
      'dd.tag.include "^${flavor}$" uses ${flavor}, which the running tag "1.0.0" cannot supply. No candidates are offered from this filter.',
      'No tags found after filtering; check you regex filters',
    ]);
  });

  test('an unresolvable exclude variable offers nothing and does not start include recovery', () => {
    const log = createLog();
    const container = createContainerForTag('1.0.0', { excludeTags: '-${flavor}$' });

    const result = getTagCandidates(container, ['1.0.1', '1.0.2'], log);

    expect(result.tags).toEqual([]);
    expect(warnings(log)).toEqual([
      'dd.tag.exclude "-${flavor}$" uses ${flavor}, which the running tag "1.0.0" cannot supply. No candidates are offered from this filter.',
      'No tags found after filtering; check you regex filters',
      'No tags found starting with a number (no prefix); check your regex filters',
    ]);
  });

  test('a tag that starts with sha is never offered when no include filter is set', () => {
    const container = createContainerForTag('sha1.2.3');

    const result = getTagCandidates(container, ['sha1.2.4', 'sha1.2.5'], createLog());

    expect(result.tags).toEqual([]);
  });

  test('only tags that start with sha are dropped, not tags that end with it', () => {
    const container = createContainerForTag('1.2.3-sha');

    const result = getTagCandidates(container, ['1.2.4-sha', '1.2.5-sha'], createLog());

    expect(result.tags).toEqual(['1.2.5-sha', '1.2.4-sha']);
  });

  test('does not compile the running version when no filter uses a variable', () => {
    // An unusable transform formula throws as soon as the running tag is transformed, so a
    // floating tag that returns early must not reach it just because a filter is set.
    const container = createContainerForTag('1.2', {
      image: {
        name: 'library/app',
        tag: { value: '1.2', semver: true, tagPrecision: 'floating' },
        digest: { watch: true },
      },
      includeTags: '^1\\.',
      transformTags: '(=>$1',
    });

    const result = getTagCandidates(container, ['1.3'], createLog());

    expect(result.tags).toEqual([]);
  });
});

describe('release maturity lookup candidates', () => {
  test('keeps only releases inside a two-segment pin', () => {
    const container = createContainerForTag('1.2');

    const candidates = getReleaseMaturityLookupCandidates(
      container,
      ['1.2.4', '1.2.5', '1.3.0', '2.2.0'],
      createLog(),
    );

    expect(candidates).toEqual([
      { tag: '1.2.5', versionTag: '1.2.5' },
      { tag: '1.2.4', versionTag: '1.2.4' },
    ]);
  });

  test('keeps only releases inside a one-segment pin', () => {
    const container = createContainerForTag('1');

    const candidates = getReleaseMaturityLookupCandidates(
      container,
      ['1.5.0', '1.9.9', '2.0.0'],
      createLog(),
    );

    expect(candidates.map((candidate) => candidate.tag)).toEqual(['1.9.9', '1.5.0']);
  });

  test('a running tag with no numeric shape offers every release, newest first', () => {
    const container = createContainerForTag('latest');

    const candidates = getReleaseMaturityLookupCandidates(
      container,
      ['1.2.3', '1.3.0', '2.0.0'],
      createLog(),
    );

    expect(candidates.map((candidate) => candidate.tag)).toEqual(['2.0.0', '1.3.0', '1.2.3']);
  });

  test('a zero-padded month is accepted for a CalVer running tag', () => {
    const container = createContainerForTag('2025.2.1');

    const candidates = getReleaseMaturityLookupCandidates(
      container,
      ['2025.03.1', '2025.2.2'],
      createLog(),
    );

    expect(candidates.map((candidate) => candidate.tag)).toEqual(['2025.03.1', '2025.2.2']);
  });

  test('a variant suffix matches whatever its letter case', () => {
    const container = createContainerForTag('1.2.3-Alpine');

    const result = getTagCandidates(container, ['1.2.4-alpine', '1.2.5-ALPINE'], createLog());

    expect(result.tags).toContain('1.2.4-alpine');
    expect(result.tags).toContain('1.2.5-ALPINE');
  });

  test('does not treat the bare release of a prerelease pin as the same family', () => {
    const container = createContainerForTag('1.5.2-rc.1');

    expect(getReleaseMaturityLookupCandidates(container, ['1.5.2'], createLog())).toEqual([]);
  });
});

describe('segment count filter', () => {
  test('does not widen a prerelease reference to its bare release', () => {
    const container = createContainerForTag('1.5.2-rc.1');

    expect(filterBySegmentCount(['1.5.2', '1.5.3-rc.1'], container)).toEqual(['1.5.3-rc.1']);
  });
});

describe('suffix compatibility', () => {
  test('accepts only a precision-only extension of the same variant suffix', () => {
    const container = createContainerForTag('1.2.3-alpine');

    const result = getTagCandidates(
      container,
      ['1.2.4-alpinex3', '1.2.4-alpine3x', '1.2.4-alpine3.21', '1.2.4-alpine-slim'],
      createLog(),
    );

    expect(result.tags).toEqual(['1.2.4-alpine3.21']);
  });

  test('a mixed-case variant suffix still matches', () => {
    const container = createContainerForTag('1.2.3-Alpine');

    const result = getTagCandidates(container, ['1.2.4-alpine', '1.2.4-ALPINE'], createLog());

    expect(result.tags).toHaveLength(2);
  });
});

describe('tag family policy', () => {
  test('trims and lowercases the family policy before comparing it', () => {
    const log = createLog();
    const container = createContainerForTag('v1.2.3', {
      includeTags: '.*',
      tagFamily: '  Loose ',
    });

    const result = getTagCandidates(container, ['1.2.4'], log);

    expect(result.tags).toEqual(['1.2.4']);
    expect(warnings(log)).toEqual([]);
  });

  test('strict policy keeps a different prefix out', () => {
    const container = createContainerForTag('v1.2.3', { includeTags: '.*' });

    expect(getTagCandidates(container, ['1.2.4'], createLog()).tags).toEqual([]);
  });

  test('a CalVer reference with major exactly 1000 accepts zero-padded months', () => {
    const container = createContainerForTag('1000.1.0');

    const result = getTagCandidates(container, ['1000.02.0'], createLog());

    expect(result.tags).toEqual(['1000.02.0']);
  });

  test('a major below 1000 rejects a zero-padded candidate', () => {
    const container = createContainerForTag('999.1.0');

    expect(getTagCandidates(container, ['999.02.0'], createLog()).tags).toEqual([]);
  });
});

describe('include filter recovery', () => {
  test('does not offer a same-core tag when the current tag is outside the include filter', () => {
    const log = createLog();
    const container = createContainerForTag('1.0.0-ls5', { includeTags: '^1\\.0\\.0-ls9$' });

    const result = getTagCandidates(container, ['1.0.0-ls9'], log);

    expect(result.tags).toEqual([]);
    expect(warnings(log)).toContain(
      'Current tag "1.0.0-ls5" is outside dd.tag.include "^1\\.0\\.0-ls9$" and no newer tag matching it was found.',
    );
  });

  test('moves forward into the include family without the no-newer-tag warning', () => {
    const log = createLog();
    const container = createContainerForTag('1.0.0', { includeTags: '^1\\.[2-9]\\.' });

    const result = getTagCandidates(container, ['1.2.0', '1.2.5', '1.1.0'], log);

    expect(result.tags).toEqual(['1.2.5', '1.2.0']);
    expect(warnings(log).some((message) => message.includes('and no newer tag matching'))).toBe(
      false,
    );
  });

  test('never moves backwards into the include family', () => {
    const container = createContainerForTag('2.0.0', { includeTags: '^1\\.' });

    expect(getTagCandidates(container, ['1.2.0', '1.9.0'], createLog()).tags).toEqual([]);
  });

  test('ignores a candidate without a numeric shape instead of throwing', () => {
    const container = createContainerForTag('1.0.0', { includeTags: '^2\\.' });

    expect(getTagCandidates(container, ['2.0.0\n'], createLog()).tags).toEqual([]);
  });
});

describe('ceiling and stops diagnostics', () => {
  function ceilingLogs(log: ReturnType<typeof createLog>) {
    return log.debug.mock.calls
      .map(([message]) => message as string)
      .filter((message) => message.includes('ignored: running tag'));
  }

  test('logs a ceiling the running tag cannot apply, once per container', () => {
    const log = createLog();
    const container = createContainerForTag('1', {
      image: { name: 'ceiling/not-applicable', tag: { value: '1', semver: true } },
      tagCeiling: 'minor',
    });

    getTagCandidates(container, ['1.1', '2'], log);
    getTagCandidates(container, ['1.1', '2'], log);

    expect(ceilingLogs(log)).toEqual([
      'dd.tag.ceiling=minor ignored: running tag "1" is not a semver version with enough segments',
    ]);
  });

  test('stays quiet when the ceiling applies', () => {
    const log = createLog();
    const container = createContainerForTag('1.2.3', {
      image: { name: 'ceiling/applicable', tag: { value: '1.2.3', semver: true } },
      tagCeiling: 'minor',
    });

    const result = getTagCandidates(container, ['1.2.4', '1.3.0'], log);

    expect(result.tags).toEqual(['1.2.4']);
    expect(ceilingLogs(log)).toEqual([]);
  });

  test('stays quiet when only a stop applies', () => {
    const log = createLog();
    const container = createContainerForTag('1.2.3', {
      image: { name: 'ceiling/stop-only', tag: { value: '1.2.3', semver: true } },
      tagStops: '2',
    });

    const result = getTagCandidates(container, ['1.2.4', '2.0.0', '3.0.0'], log);

    expect(result.tags).toEqual(['2.0.0', '1.2.4']);
    expect(ceilingLogs(log)).toEqual([]);
  });

  test('joins the ceiling and stops that were ignored', () => {
    const log = createLog();
    const container = createContainerForTag('latest', {
      image: { name: 'ceiling/both', tag: { value: 'latest', semver: false } },
      tagCeiling: 'minor',
      tagStops: '2',
    });

    getTagCandidates(container, ['1.2.3'], log);

    expect(ceilingLogs(log)).toEqual([
      'dd.tag.ceiling=minor and dd.tag.stops=2 ignored: running tag "latest" is not a semver version with enough segments',
    ]);
  });

  test('lists every invalid stop entry', () => {
    const log = createLog();
    const container = createContainerForTag('1.2.3', { tagStops: 'abc,def' });

    getTagCandidates(container, ['1.2.4'], log);

    expect(warnings(log)).toContain(
      'Ignoring invalid dd.tag.stops entries "abc", "def" (use dotted versions such as "27,28" or "13.8.8")',
    );
  });

  test('forgets what it already logged once 1000 containers have been remembered', async () => {
    // The memory is module state shared with the tests above, so start from a fresh module.
    vi.resetModules();
    const fresh = await import('./tag-candidates.js');
    const log = createLog();
    const build = (index: number) =>
      createContainerForTag('latest', {
        image: { name: `ceiling/bulk-${index}`, tag: { value: 'latest', semver: false } },
        tagCeiling: 'major',
      });

    for (let index = 0; index < 1000; index += 1) {
      fresh.getTagCandidates(build(index), [], log);
    }
    expect(ceilingLogs(log)).toHaveLength(1000);

    // Still remembered: no new log.
    fresh.getTagCandidates(build(0), [], log);
    expect(ceilingLogs(log)).toHaveLength(1000);

    // The 1001st distinct container empties the memory, so the first one logs again.
    fresh.getTagCandidates(build(1000), [], log);
    expect(ceilingLogs(log)).toHaveLength(1001);
    fresh.getTagCandidates(build(0), [], log);
    expect(ceilingLogs(log)).toHaveLength(1002);
  });
});

describe('candidate filtering', () => {
  test('a tag with no version drops out at the semver stage, not the family stage', () => {
    const log = createLog();
    const container = createContainerForTag('1.2.3', { includeTags: '.*' });

    const result = getTagCandidates(container, ['latest'], log);

    expect(result.tags).toEqual([]);
    expect(warnings(log)).toEqual([]);
    expect(log.debug).toHaveBeenCalledWith(
      'Tag candidate filter counters (strict): input=1, prefix=skipped, semver=0, family=0, greater=0, output=0; dropped(prefix=0, semver=1, family=0, greater=0)',
    );
  });

  test('reports how many tags each stage dropped', () => {
    const log = createLog();
    const container = createContainerForTag('app-1.2.3');

    const result = getTagCandidates(
      container,
      [
        'app-1.2.4',
        'app-1.2.5',
        'app-latest',
        'other-1.2.6',
        'app-1.2.3.4',
        'app-1.2.3',
        'app-1.2.2',
        'zzz',
      ],
      log,
    );

    expect(result.tags).toEqual(['app-1.2.5', 'app-1.2.4']);
    expect(log.debug).toHaveBeenCalledWith(
      'Tag candidate filter counters (strict): input=8, prefix=6, semver=5, family=4, greater=2, output=2; dropped(prefix=2, semver=1, family=1, greater=2)',
    );
  });

  test('works without a debug logger', () => {
    const container = createContainerForTag('1.2.3');

    const result = getTagCandidates(container, ['1.2.4'], undefined as any);

    expect(result.tags).toEqual(['1.2.4']);
  });

  test('strict policy flags a family mismatch when a parsed tag matched no family', () => {
    const log = createLog();
    const container = createContainerForTag('1.2.3-ls1', { includeTags: '.*' });

    const result = getTagCandidates(container, ['1.2.4', 'nightly'], log);

    expect(result.tags).toEqual([]);
    expect(warnings(log)).toEqual([
      'No tags found in the same inferred family as "1.2.3-ls1". Set dd.tag.family=loose to allow cross-family semver updates.',
    ]);
  });
});

describe('numeric comparison', () => {
  test('compares leading-zero digit runs by value', () => {
    const container = createContainerForTag('1.0.007');

    expect(getTagCandidates(container, ['1.0.8', '1.0.6'], createLog()).tags).toEqual(['1.0.8']);
  });

  test('a longer numeric core outranks a shorter one with the same leading segments', () => {
    const container = createContainer({
      image: { name: 'library/app', tag: { value: 'stable', semver: false } },
      includeTags: '^1\\.',
    });

    const result = getTagCandidates(container, ['1.2.0', '1.2.0.5'], createLog());

    expect(result.tags).toEqual(['1.2.0.5', '1.2.0']);
  });

  test('ranks four-component version cores numerically', () => {
    const container = createContainerForTag('4.0.9.2244-ls1');

    const result = getTagCandidates(
      container,
      ['4.0.9.2250-ls2', '4.0.19.2979-ls100', '4.0.19.2979-ls322', '4.0.9.2300-ls1'],
      createLog(),
    );

    expect(result.tags).toEqual([
      '4.0.19.2979-ls322',
      '4.0.19.2979-ls100',
      '4.0.9.2300-ls1',
      '4.0.9.2250-ls2',
    ]);
  });

  test('ranks rebuild counters numerically whatever the input order', () => {
    const container = createContainerForTag('1.2.2-ls50');
    const descending = ['1.2.3-ls101', '1.2.3-ls100', '1.2.3-ls99'];

    for (const input of [descending, [...descending].reverse()]) {
      const result = getTagCandidates(container, input, createLog());
      expect(result.tags).toEqual(descending);
    }
  });

  test('compares every embedded counter, not just the first', () => {
    const container = createContainerForTag('1.0.0-b3.dev1-ls1');

    const result = getTagCandidates(
      container,
      ['1.0.1-b3.dev99-ls235', '1.0.1-b3.dev101-ls250'],
      createLog(),
    );

    expect(result.tags).toEqual(['1.0.1-b3.dev101-ls250', '1.0.1-b3.dev99-ls235']);
  });

  test('prefers the exact suffix template over a merely compatible one at the same version', () => {
    const container = createContainerForTag('1.2.2-alpine3');

    const result = getTagCandidates(container, ['1.2.3-alpine', '1.2.3-alpine3'], createLog());

    expect(result.tags).toEqual(['1.2.3-alpine3', '1.2.3-alpine']);
  });

  test('orders suffix templates that differ from each other by their semver precedence', () => {
    const container = createContainerForTag('1.2.2-alpine3');

    const result = getTagCandidates(container, ['1.2.3-alpine', '1.2.3-alpine3.21'], createLog());

    expect(result.tags).toEqual(['1.2.3-alpine3.21', '1.2.3-alpine']);
  });

  test('falls back to semver precedence when the counters tie', () => {
    const container = createContainerForTag('0.9.0-ls1');

    const result = getTagCandidates(container, ['1.0.0-LS1', '1.0.0-ls1'], createLog());

    expect(result.tags).toEqual(['1.0.0-ls1', '1.0.0-LS1']);
  });
});

describe('non-semver current tag with an include filter', () => {
  test('advises only tags that parse as versions', () => {
    const log = createLog();
    const container = createContainer({
      image: { name: 'library/app', tag: { value: 'stable', semver: false } },
      includeTags: '.*',
    });

    const result = getTagCandidates(container, ['latest', '1.2.3', '2.0.0', 'edge'], log);

    expect(result.tags).toEqual(['2.0.0', '1.2.3']);
  });

  test('sorts a tag that has no numeric shape against one that does', () => {
    const container = createContainer({
      image: { name: 'library/app', tag: { value: 'stable', semver: false } },
      includeTags: '^1\\.',
    });

    const result = getTagCandidates(container, ['1.2.3\n', '1.2.4'], createLog());

    expect(result.tags).toEqual(['1.2.4', '1.2.3\n']);
  });
});

describe('pin gate', () => {
  test('explains the digest-only gate to the debug log when digest watching is on', () => {
    const log = createLog();

    const result = getTagCandidates(createPinnedContainer('1.2.3'), ['1.2.4'], log);

    expect(result.noUpdateReason).toBeUndefined();
    expect(log.debug).toHaveBeenCalledWith(
      'Pinned tag "1.2.3" is compared by digest only. Set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.',
    );
  });

  test('does not need a debug logger', () => {
    const result = getTagCandidates(createPinnedContainer('1.2.3'), ['1.2.4'], undefined as any);

    expect(result.insight).toEqual({ tag: '1.2.4', kind: 'patch' });
  });

  test('tells the user how to restore detection when digest watching is off and an insight shows', () => {
    const container = createPinnedContainer('1.2.3', {
      image: {
        name: 'library/app',
        tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' },
        digest: { watch: false },
      },
    });

    const withInsight = getTagCandidates(container, ['1.2.4'], createLog());
    const withoutInsight = getTagCandidates(container, [], createLog());

    expect(withInsight.noUpdateReason).toContain(
      'a newer same-family tag is still shown for information). Remove the digest-watch override',
    );
    expect(withoutInsight.noUpdateReason).toContain(
      'so no update detection is running. Remove the digest-watch override (dd.watch.digest=false label or imgset watch.digest=false) to detect same-tag rebuilds, or set dd.tag.family=loose or add a dd.tag.include filter to allow semver version climbing.',
    );
  });

  test('explains the floating alias gate to the debug log when digest watching is on', () => {
    const log = createLog();
    const container = createContainer({
      image: {
        name: 'library/app',
        tag: { value: '3.3', semver: true, tagPrecision: 'floating' },
        digest: { watch: true },
      },
    });

    const result = getTagCandidates(container, ['3.4'], log);

    expect(result.tags).toEqual([]);
    expect(log.debug).toHaveBeenCalledWith(
      'Floating tag alias "3.3" is compared by digest in strict tag-family mode. Set dd.tag.family=loose to allow cross-tag semver updates.',
    );
  });

  test('offers the bare release as an insight for a prerelease pin', () => {
    const result = getTagCandidates(createPinnedContainer('1.5.2-rc.1'), ['1.5.2'], createLog());

    expect(result.insight).toEqual({ tag: '1.5.2', kind: 'patch' });
  });

  test('does not offer a more precise spelling of the same prerelease as an insight', () => {
    const result = getTagCandidates(
      createPinnedContainer('1.5.2-rc'),
      ['1.5.2-rc1.2'],
      createLog(),
    );

    expect(result.insight).toBeUndefined();
  });

  test('offers a newer core in a more precise spelling of the same variant as an insight', () => {
    const result = getTagCandidates(
      createPinnedContainer('1.5.2-alpine'),
      ['1.5.3-alpine3.21'],
      createLog(),
    );

    expect(result.insight).toEqual({ tag: '1.5.3-alpine3.21', kind: 'patch' });
  });

  test('does not offer the same version in a more precise variant spelling as an insight', () => {
    const result = getTagCandidates(
      createPinnedContainer('1.5.2-alpine'),
      ['1.5.2-alpine3.21'],
      createLog(),
    );

    expect(result.insight).toBeUndefined();
  });

  test('reports no insight when nothing newer exists', () => {
    const result = getTagCandidates(
      createPinnedContainer('1.5.2'),
      ['1.5.1', '1.5.2'],
      createLog(),
    );

    expect(result.insight).toBeUndefined();
  });

  test('still offers an insight when the current tag has no numeric shape', () => {
    const result = getTagCandidates(createPinnedContainer('1.2.3\n'), ['1.2.4'], createLog());

    expect(result.insight).toEqual({ tag: '1.2.4', kind: 'patch' });
  });

  test('applies the current prefix to insight candidates when the current tag has no numeric shape', () => {
    const result = getTagCandidates(createPinnedContainer('1.2.3\n'), ['v1.2.4'], createLog());

    expect(result.insight).toBeUndefined();
  });
});
