import { performance } from 'node:perf_hooks';
import { RE2JS } from 're2js';
import { describe, expect, test, vi } from 'vitest';

import { getNumericTagShape as getSharedNumericTagShape } from '../../../tag/precision.js';
import {
  filterBySegmentCount,
  getCurrentPrefix,
  getFirstDigitIndex,
  getNumericTagShape,
  getReleaseMaturityLookupCandidates,
  getTagCandidates,
  isPrereleaseSuffix,
} from './tag-candidates.js';

function createContainer(overrides: Record<string, unknown> = {}) {
  return {
    image: {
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

describe('docker tag candidates module', () => {
  test('returns strict-family no-update reason when only cross-family tags are higher', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3-ls132',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['1.2.2-ls132', '1.2.4'], log);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toContain(
      'Strict tag-family policy filtered out 1 higher semver tag(s)',
    );
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('dd.tag.family=loose'));
  });

  test('allows CalVer tags with zero-padded months through strict family filter (#202)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '2025.11.1',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(
      container,
      ['2025.11.1', '2026.02.0', '2026.01.0', '2025.09.3'],
      log,
    );

    expect(result.tags).toContain('2026.02.0');
    expect(result.tags).toContain('2026.01.0');
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('allows CalVer upgrade when both reference and candidate have zero-padded segments', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '2025.01.3',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['2025.01.3', '2025.02.0'], log);

    expect(result.tags).toContain('2025.02.0');
  });

  test('allows CalVer zero-padded month family matches in filterBySegmentCount', () => {
    const filtered = filterBySegmentCount(
      ['2026.02.0', '2026.2.0', '2026.02', 'v2026.02.0'],
      createContainer({
        image: {
          tag: {
            value: '2025.11.1',
            semver: true,
          },
        },
      }),
    );

    expect(filtered).toEqual(['2026.02.0', '2026.2.0']);
  });

  test('rejects floating semver aliases (e.g. "3.3" alongside "3.3.0") as not-greater (#342)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '3.3.0',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    // Mirrors afadil/wealthfolio's published tags: floating "3.3" alias for the
    // same digest as "3.3.0", plus older releases. The "3.3" alias must not be
    // counted as a higher-semver candidate dropped by the family filter.
    const result = getTagCandidates(
      container,
      ['3.3', '3.3.0', '3.2', '3.2.1', '3.2.0', '3.1.2'],
      log,
    );

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toBeUndefined();
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('higher semver tag(s) outside the inferred family'),
    );
  });

  test('rejects two-digit prefixed alias ("v3.3") of three-digit current ("v3.3.0") (#342)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'v3.3.0',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['v3.3', 'v3.3.0', 'v3.2.1'], log);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toBeUndefined();
  });

  test('still rejects zero-padded tags for non-CalVer semver in strict mode', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '5.1.4',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    // '20.04.1' has a leading zero in '04' but reference major is 5 (not CalVer).
    // Should be rejected as a cross-family jump.
    const result = getTagCandidates(container, ['5.1.4', '20.04.1', '5.1.5'], log);

    expect(result.tags).not.toContain('20.04.1');
    expect(result.tags).toContain('5.1.5');
  });

  test('allows include-filter recovery for semver image outside include regex', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '0.9.0',
          semver: true,
        },
      },
      includeTags: '^1\\..*',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['1.9.0', '1.10.0'], log);

    expect(result.tags).toEqual(['1.10.0', '1.9.0']);
  });

  test('does not enable include-filter recovery when current semver tag matches include regex', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.5.0',
          semver: true,
        },
      },
      includeTags: '^1\\..*',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['1.4.0', '1.3.0'], log);

    expect(result.tags).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('returns no candidates for non-semver image without includeTags', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'latest',
          semver: false,
        },
      },
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['1.2.0', '1.3.0'], log);

    expect(result.tags).toEqual([]);
  });

  test('keeps strict floating version aliases on the current tag', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '16-alpine',
          semver: true,
          tagPrecision: 'floating',
        },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['16-alpine', '16.1-alpine', '17-alpine'], log);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toContain('Floating tag alias "16-alpine"');
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Floating tag alias'));
  });

  test('climbs a floating tag of a locally built image that declares an upstream base', () => {
    const container = createContainer({
      image: {
        isLocalImage: true,
        registry: { lookupImage: 'library/postgres' },
        tag: { value: '16', semver: true, tagPrecision: 'floating' },
      },
      tagFamily: 'strict',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['16', '17', '18'], log);

    expect(result.noUpdateReason).toBeUndefined();
    expect(result.tags[0]).toBe('18');
  });

  test('suppresses noUpdateReason for floating strict-mode when digest watch is enabled', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'latest',
          semver: true,
          tagPrecision: 'floating',
        },
        digest: { watch: true },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['latest', '1.0.0', '2.0.0'], log);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toBeUndefined();
  });

  test('floating alias with digest.watch=false → noUpdateReason explains digest watching is disabled, no false digest-comparison claim (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '16-alpine',
          semver: true,
          tagPrecision: 'floating',
        },
        digest: { watch: false },
      },
      tagFamily: 'strict',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['16-alpine', '16.1-alpine', '17-alpine'], log);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toContain('Floating tag alias');
    expect(result.noUpdateReason).toContain('digest watching is disabled');
    expect(result.noUpdateReason).not.toContain('is compared by digest in strict tag-family mode');
  });

  test('handles floating strict-mode without a debug-capable log container', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'stable',
          semver: true,
          tagPrecision: 'floating',
        },
      },
      tagFamily: 'strict',
    });

    const result = getTagCandidates(container, ['stable', '1.0.0'], undefined as any);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toContain('Floating tag alias "stable"');
  });

  test('allows floating version aliases to cross tags when tag family is loose', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '16-alpine',
          semver: true,
          tagPrecision: 'floating',
        },
      },
      tagFamily: 'loose',
    });
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(container, ['16-alpine', '16.1-alpine', '17-alpine'], log);

    expect(result.tags).toEqual(['17-alpine']);
  });

  test('keeps segment count and prefix/suffix family in filterBySegmentCount', () => {
    const filtered = filterBySegmentCount(
      ['1.2.4', '1.2.4-ls133', '1.2.4-r1', '1.2', 'v1.2.4-ls133'],
      createContainer({
        image: {
          tag: {
            value: '1.2.3-ls132',
            semver: true,
          },
        },
      }),
    );

    expect(filtered).toEqual(['1.2.4-ls133']);
  });

  test('exposes digit/prefix helpers', () => {
    expect(getFirstDigitIndex('release-v2026.3.0')).toBe(9);
    expect(getFirstDigitIndex('latest')).toBe(-1);
    expect(getFirstDigitIndex('v0.0.1')).toBe(1);
    expect(getFirstDigitIndex('v9.0.1')).toBe(1);
    expect(getCurrentPrefix('v2026.3.0')).toBe('v');
    expect(getCurrentPrefix('2026.3.0')).toBe('');
  });

  test('drops sha-prefixed tags by default when includeTags is not set', () => {
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(createContainer(), ['sha999', '1.0.1', '1.0.2'], log);

    expect(result.tags).toEqual(['1.0.2', '1.0.1']);
  });

  test('applies excludeTags regex after include filtering', () => {
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(
      createContainer({
        includeTags: '^1\\..*',
        excludeTags: 'beta',
      }),
      ['1.0.1', '1.0.2-beta', '1.0.3'],
      log,
    );

    expect(result.tags).toEqual(['1.0.3', '1.0.1']);
  });

  test('drops .sig tags before semver candidate filtering', () => {
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(
      createContainer({
        includeTags: '^1\\..*',
        transformTags: '^(.*)\\.sig$ => $1',
      }),
      ['1.0.1.sig', '1.0.2'],
      log,
    );

    expect(result.tags).toEqual(['1.0.2']);
  });

  test('drops non-semver candidates during semver filtering', () => {
    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const result = getTagCandidates(
      createContainer({ includeTags: '.*' }),
      ['not-a-semver', '1.0.1'],
      log,
    );

    expect(result.tags).toEqual(['1.0.1']);
  });

  test('returns original segment candidates when current tag has no numeric shape', () => {
    const inputTags = ['latest', 'stable', 'edge'];
    const filtered = filterBySegmentCount(
      inputTags,
      createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
      }),
    );

    expect(filtered).toEqual(inputTags);
  });

  test('reports error message from non-Error object with string message property', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw { message: 'custom compile failure' };
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('custom compile failure'));
    compileSpy.mockRestore();
  });

  test('falls back to String(error) for thrown non-Error primitive', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw 42;
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('42'));
    compileSpy.mockRestore();
  });

  test('falls back to String(error) for thrown null', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw null;
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith('Invalid regex pattern "anything": null');
    compileSpy.mockRestore();
  });

  test('uses the native Error message text without stringifying the full Error object', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw new Error('native compile failure');
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith(
      'Invalid regex pattern "anything": native compile failure',
    );
    compileSpy.mockRestore();
  });

  test('stringifies object errors when the message field is not a string', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw { message: { reason: 'custom compile failure' } };
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[object Object]'));
    compileSpy.mockRestore();
  });

  test('stringifies object errors when the message field is missing', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementation(() => {
      throw { reason: 'custom compile failure' };
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(createContainer({ includeTags: 'anything' }), ['1.0.1'], log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('[object Object]'));
    compileSpy.mockRestore();
  });

  test('extracts numeric tag shape with multi-digit segments and suffixes', () => {
    expect(getNumericTagShape('2025.11.1-alpine3.21', undefined)).toEqual({
      prefix: '',
      numericSegments: ['2025', '11', '1'],
      suffix: '-alpine3.21',
    });
  });

  test('reuses the shared numeric tag shape parser from tag/precision', () => {
    expect(getNumericTagShape).toBe(getSharedNumericTagShape);
  });

  test('rejects numeric tag shape parsing when the transformed tag contains newlines', () => {
    expect(getNumericTagShape('\n1.2.3', undefined)).toBeNull();
    expect(getNumericTagShape('1.2.3\nbeta', undefined)).toBeNull();
  });

  test('sort output is identical whether transform is applied once up-front or per-compare', () => {
    // Regression guard for the pre-compute-before-sort optimisation.
    // The sorted order must match what a naive in-comparator transform would produce.
    const container = createContainer({
      image: {
        tag: {
          value: 'v1.0.0',
          semver: true,
        },
      },
      transformTags: '^v(\\d+\\.\\d+\\.\\d+)$ => $1',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const inputTags = ['v1.0.1', 'v1.2.0', 'v1.0.5', 'v1.1.3', 'v2.0.0', 'v1.0.2'];
    const result = getTagCandidates(container, inputTags, log);

    // Expect descending semver order after transform strips the 'v' prefix
    expect(result.tags).toEqual(['v2.0.0', 'v1.2.0', 'v1.1.3', 'v1.0.5', 'v1.0.2', 'v1.0.1']);
  });

  describe('specific-tag pin gate', () => {
    test('specific v1.13.3, no labels → digest-only, no semver climb', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['v1.13.3', 'v1.13.4', 'v1.14.0', 'v1.46.1', 'v2.0.0'],
        log,
      );

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Pinned tag');
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Pinned tag'));
    });

    test('specific v1.13.3 + dd.tag.include → climbs within filter, not beyond', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        includeTags: '^v1\\.13\\.',
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.13.4', 'v1.14.0', 'v1.46.1'], log);

      expect(result.tags).toContain('v1.13.4');
      expect(result.tags).not.toContain('v1.14.0');
      expect(result.tags).not.toContain('v1.46.1');
    });

    test('specific v1.13.3 + dd.tag.family=loose → semver climb allowed', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.13.4', 'v1.14.0', 'v1.46.1'], log);

      expect(result.tags).toContain('v1.46.1');
    });

    test('floating latest with no labels → unchanged (floating gate fires, not specific gate)', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: true,
            tagPrecision: 'floating',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['latest', '1.0.0', '2.0.0'], log);

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Floating tag alias');
    });

    test('specific CalVer 2026.3.0, no labels → pinned, no semver climb', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '2026.3.0',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['2026.3.0', '2026.4.0', '2027.1.0'], log);

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Pinned tag');
    });

    test('specific pin with digest.watch=true → noUpdateReason is undefined', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
          digest: { watch: true },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.13.4', 'v1.46.1'], log);

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toBeUndefined();
    });

    test('specific pin with digest.watch=false → noUpdateReason explains digest watching is disabled, no false digest-comparison claim (#498)', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
          digest: { watch: false },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.13.4', 'v1.46.1'], log);

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Pinned tag');
      expect(result.noUpdateReason).toContain('digest watching is disabled');
      expect(result.noUpdateReason).not.toContain('is compared by digest only');
    });

    test('specific suffixed 3-segment 1.13.3-bookworm, no labels → digest-only, no semver climb', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.13.3-bookworm',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['1.13.3-bookworm', '1.13.4-bookworm', '1.14.0-bookworm', '1.46.1-bookworm'],
        log,
      );

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Pinned tag');
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Pinned tag'));
    });

    test('specific 4-segment 1.2.3.4, no labels → digest-only, no semver climb', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.2.3.4',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.3.4', '1.2.3.5', '1.3.0.0'], log);

      expect(result.tags).toEqual([]);
      expect(result.noUpdateReason).toContain('Pinned tag');
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Pinned tag'));
    });
  });

  test('processes large tag lists within lightweight runtime budget', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.15.2-alpine3.21',
          semver: true,
        },
      },
      includeTags: '^1\\..*',
      excludeTags: '.*-rc.*',
      tagFamily: 'strict',
    });

    const tags = Array.from({ length: 1_000 }, (_, index) => {
      if (index % 41 === 0) return `1.${index}.0-rc1`;
      if (index % 13 === 0) return `2.${index % 30}.0`;
      return `1.${index % 40}.${index % 15}-alpine3.${index % 30}`;
    });

    const log = {
      warn: vi.fn(),
      debug: vi.fn(),
    };

    const runs = 5;
    let totalMs = 0;
    let lastResult = getTagCandidates(container, tags, log);
    for (let run = 0; run < runs; run += 1) {
      const started = performance.now();
      lastResult = getTagCandidates(container, tags, log);
      totalMs += performance.now() - started;
    }

    expect(lastResult.tags.length).toBeGreaterThan(0);
    const avgMs = totalMs / runs;
    expect(avgMs).toBeLessThan(200);
  });

  test('fails closed when excludeTags regex fails to compile', () => {
    const compileSpy = vi.spyOn(RE2JS, 'compile').mockImplementationOnce(() => {
      throw new Error('bad regex');
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(
      createContainer({ excludeTags: '[invalid' }),
      ['1.0.1', '1.0.2'],
      log,
    );

    expect(result.tags).toEqual([]);
    expect(result.error).toContain('Tag exclude filter "[invalid" is invalid');
    expect(result.error).toContain('bad regex');
    compileSpy.mockRestore();
  });

  test('fails closed when includeTags regex fails to compile', () => {
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(
      createContainer({ includeTags: '[invalid' }),
      ['1.0.1', '1.0.2'],
      log,
    );

    expect(result.tags).toEqual([]);
    expect(result.error).toContain('Tag include filter "[invalid" is invalid');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid regex pattern'));
  });

  test('fails closed when a filter pattern exceeds the maximum length', () => {
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(
      createContainer({ excludeTags: 'a'.repeat(1025) }),
      ['1.0.1'],
      log,
    );

    expect(result.tags).toEqual([]);
    expect(result.error).toContain('exceeds maximum length');
  });

  // Coverage for branch: specific-tag pin gate without debug function
  test('specific pin gate does not throw when logContainer has no debug function', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'v1.0.0',
          semver: true,
          tagPrecision: 'specific',
        },
      },
      tagFamily: 'strict',
    });
    const log = { warn: vi.fn() };

    const result = getTagCandidates(container, ['v1.0.1', 'v1.1.0'], log as any);

    expect(result.tags).toEqual([]);
    expect(result.noUpdateReason).toContain('Pinned tag');
  });

  // Coverage for pre-existing branch: regex pattern length exceeds 1024 chars
  test('warns and returns null when includeTags regex pattern exceeds max length', () => {
    const log = { warn: vi.fn(), debug: vi.fn() };
    const overLongPattern = 'a'.repeat(1025);

    const result = getTagCandidates(
      createContainer({ includeTags: overLongPattern }),
      ['1.0.1'],
      log,
    );

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Regex pattern exceeds maximum length'),
    );
    // When includeTags compile fails, baseTags is unfiltered — falls through non-semver path
    expect(result).toBeDefined();
  });

  // Coverage for pre-existing branch: no prefix (tag starts with a digit, no prefix string)
  test('warns with no-prefix message when current tag has no alphabetic prefix', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3',
          semver: true,
        },
      },
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // Pass tags that don't start with digits and don't start with '1'
    getTagCandidates(container, ['v1.2.4', 'v1.3.0'], log);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('No tags found starting with a number'),
    );
  });

  // Coverage for pre-existing branch: tagFamily is undefined/falsy → strict
  test('returns strict when tagFamily is undefined', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3',
          semver: true,
        },
      },
      tagFamily: undefined,
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // Should not warn about invalid tagFamily when it's undefined
    const result = getTagCandidates(container, ['1.2.4'], log);
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('Invalid tag family'));
    expect(result.tags).toContain('1.2.4');
  });

  // Coverage for pre-existing branch: isSemverFamilyMatch with null referenceShape
  test('skips family matching but offers nothing when current tag has no parseable numeric shape', () => {
    // Tag 'latest' has no numeric segments → referenceShape is null → isSemverFamilyMatch returns true
    const container = createContainer({
      image: {
        tag: {
          value: 'latest',
          semver: true,
          // No tagPrecision set — not 'floating', so floating gate doesn't fire
        },
      },
      includeTags: '^\\d+',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['1.0.0', '2.0.0'], log);

    // With no referenceShape, family matching is skipped, but recovery has no
    // numeric core to compare against (#1499), so nothing is offered.
    expect(result.tags).toEqual([]);
  });

  // Coverage for pre-existing branch: invalid tagFamily warns and falls back to strict
  test('warns and falls back to strict when tagFamily has an invalid value', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3',
          semver: true,
        },
      },
      tagFamily: 'invalid-value',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // Should still run and fall back to strict behavior
    const result = getTagCandidates(container, ['1.2.4', '1.3.0'], log);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid tag family policy "invalid-value"'),
    );
    expect(result.tags).toContain('1.2.4');
  });

  // Coverage for pre-existing branch: logSemverCandidateFilterStats returns early when no debug function
  test('does not throw when logContainer has no debug function during stats logging', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3',
          semver: true,
        },
      },
    });
    // Logger without debug function
    const log = { warn: vi.fn() };

    expect(() => getTagCandidates(container, ['1.2.4'], log as any)).not.toThrow();
  });

  // Coverage for pre-existing branch: non-semver tag + includeTags returns semver tags from filtered set
  test('returns semver tags for non-semver tag with includeTags when filtered tags include semver', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // Include filter passes v-prefixed tags; filterSemverOnly keeps valid semver only
    const result = getTagCandidates(container, ['v1.0.0', 'v1.1.0', 'not-semver'], log);

    expect(result.tags).toContain('v1.1.0');
    expect(result.tags).toContain('v1.0.0');
  });

  // Coverage for branch: non-semver tag + includeTags when none of the filtered tags parse as semver
  test('returns empty tags for non-semver tag with includeTags when no filtered tags are semver', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v\\d+\\.\\d+\\.\\d+$',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // All tags pass include filter but none parse as semver
    const result = getTagCandidates(container, ['nightly', 'unstable'], log);

    expect(result.tags).toEqual([]);
  });

  // #859: linuxserver/plex repro at the actionable-candidate layer — a bare
  // integer build-number tag ("168") must never outrank a real dotted
  // release ("1.43.3") in this fallback recommendation either.
  describe('non-semver current tag with includeTags never ranks a bare integer over a real dotted version (#859)', () => {
    test('picks the real dotted version over a bare integer', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
        includeTags: String.raw`^\d+(\.\d+)*$`,
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['168', '1.43.3'], log);

      expect(result.tags[0]).toBe('1.43.3');
      expect(result.tags).not.toContain('168');
    });

    test('picks a numerically higher bare integer when the population is genuinely integer-only', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
        includeTags: String.raw`^\d+$`,
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['9', '10'], log);

      expect(result.tags[0]).toBe('10');
    });

    // This branch's eligibility stays permissive (tolerates prerelease tags,
    // unlike tag/suggest.ts's stable-only badge — see selectVersionPopulation
    // in tag/version-population.ts), so a prerelease-only real version is
    // itself an eligible, non-bare-integer "preferred" candidate here and
    // wins outright rather than triggering the "no safe suggestion" rule.
    test('a prerelease-only real version still outranks a bare integer', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
        includeTags: String.raw`^(\d+|\d+\.\d+\.\d+-rc\.\d+)$`,
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['168', '1.44.0-rc.1'], log);

      expect(result.tags[0]).toBe('1.44.0-rc.1');
      expect(result.tags).not.toContain('168');
    });

    test('an includeTags filter that narrows the population to integers-only lets the integer win', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
        includeTags: String.raw`^\d+$`,
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['168', '1.43.3'], log);

      expect(result.tags[0]).toBe('168');
    });

    test('applies dd.tag.transform before classifying bare integers vs real versions', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'latest',
            semver: false,
          },
        },
        includeTags: '^build-',
        transformTags: 'build-(.+) => $1',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['build-168', 'build-1.43.3'], log);

      expect(result.tags[0]).toBe('build-1.43.3');
      expect(result.tags).not.toContain('build-168');
    });
  });

  // Coverage for pre-existing branch: warn when filteredTags is empty after include/exclude
  test('warns when all tags are filtered out before semver candidate pass', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.0.0',
          semver: true,
        },
      },
      includeTags: '^will-never-match-anything$',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    getTagCandidates(container, ['1.0.1', '1.0.2'], log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('No tags found after filtering'));
  });

  // Coverage for pre-existing branch: warn when no tags pass prefix filter
  test('warns when no candidate tags match the current tag prefix', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'v1.0.0',
          semver: true,
        },
      },
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // All candidates start with 'r' not 'v'
    getTagCandidates(container, ['r1.0.1', 'r1.0.2'], log);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("No tags found with existing prefix: 'v'"),
    );
  });

  // Coverage for pre-existing branch: warn when semver candidates exist but none in same family
  test('warns when semver tags exist but none are in the same inferred family', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3-arm64',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    // Candidates are valid semver but with different suffix family
    getTagCandidates(container, ['1.2.4-amd64', '1.3.0-amd64'], log);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('No tags found in the same inferred family'),
    );
  });

  // #498: loose mode previously bypassed the suffix/variant guard entirely
  // (isSemverFamilyMatch returned true before isStrictFamilyMatch/isSuffixCompatible
  // ever ran). Fixed so loose still requires a compatible suffix; it only relaxes
  // prefix equality and leading-zero rules.
  test('loose mode still enforces the suffix/variant guard — a bare tag is not a candidate for a suffixed reference (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3-ls132',
          semver: true,
        },
      },
      tagFamily: 'loose',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['1.2.3-ls132', '1.2.4', '1.2.4-ls133'], log);

    // '1.2.4' (bare) is rejected — only the same-variant '1.2.4-ls133' remains.
    expect(result.tags).toEqual(['1.2.4-ls133']);
  });

  // DR-125: isSuffixCompatible previously accepted a candidate whose suffix
  // template was a startsWith-prefix or -extension of the reference's, so a
  // container on "1.27.3-alpine" could climb to "1.28.0-alpine-perl" (a
  // variant swap), and one on "1.27.3-alpine-slim" could climb to
  // "1.28.0-alpine" (losing the "-slim" variant). Fixed to require the
  // suffix template match exactly (aside from the precision-only extension
  // carved out in isPrecisionOnlyExtension). This mirrors nginx's real tag
  // set (bare, -alpine, -alpine-slim, -alpine-perl, -perl).
  describe('nginx-style variant matrix — suffix must match exactly (DR-125)', () => {
    const nginxCandidates = [
      '1.28.0',
      '1.28.0-alpine',
      '1.28.0-alpine-slim',
      '1.28.0-alpine-perl',
      '1.28.0-perl',
    ];

    const referenceToOwnVariant: [string, string][] = [
      ['1.27.3', '1.28.0'],
      ['1.27.3-alpine', '1.28.0-alpine'],
      ['1.27.3-alpine-slim', '1.28.0-alpine-slim'],
      ['1.27.3-alpine-perl', '1.28.0-alpine-perl'],
      ['1.27.3-perl', '1.28.0-perl'],
    ];

    test.each(referenceToOwnVariant)(
      'strict mode: reference %s only climbs to its own-variant candidate',
      (reference, ownVariant) => {
        const container = createContainer({
          image: { tag: { value: reference, semver: true } },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, [reference, ...nginxCandidates], log);

        expect(result.tags).toEqual([ownVariant]);
      },
    );

    test.each(referenceToOwnVariant)(
      'loose mode: reference %s only climbs to its own-variant candidate',
      (reference, ownVariant) => {
        const container = createContainer({
          image: { tag: { value: reference, semver: true } },
          tagFamily: 'loose',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, [reference, ...nginxCandidates], log);

        expect(result.tags).toEqual([ownVariant]);
      },
    );

    test('a dd.tag.include filter matching every candidate does not reintroduce a cross-variant pick', () => {
      const container = createContainer({
        image: { tag: { value: '1.27.3-alpine', semver: true } },
        tagFamily: 'strict',
        includeTags: '.*',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.27.3-alpine', ...nginxCandidates], log);

      expect(result.tags).toEqual(['1.28.0-alpine']);
    });

    // Review finding: strict mode was the only family policy exercised
    // alongside dd.tag.include above — loose mode shares the same
    // isSuffixCompatible guard (see isSemverFamilyMatch's #498 comment), but
    // had no matrix coverage combined with an include filter. Cover both a
    // wide-open include ('.*') and a narrower one ('^1\..*') that still
    // admits every nginx variant, to confirm the include filter's population
    // never reintroduces a cross-variant pick under loose family matching.
    test.each(referenceToOwnVariant)(
      'loose mode + dd.tag.include=.*: reference %s only climbs to its own-variant candidate',
      (reference, ownVariant) => {
        const container = createContainer({
          image: { tag: { value: reference, semver: true } },
          tagFamily: 'loose',
          includeTags: '.*',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, [reference, ...nginxCandidates], log);

        expect(result.tags).toEqual([ownVariant]);
      },
    );

    test.each(referenceToOwnVariant)(
      'loose mode + dd.tag.include=^1\\..* (narrower, still admits every variant): reference %s only climbs to its own-variant candidate',
      (reference, ownVariant) => {
        const container = createContainer({
          image: { tag: { value: reference, semver: true } },
          tagFamily: 'loose',
          includeTags: '^1\\..*',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, [reference, ...nginxCandidates], log);

        expect(result.tags).toEqual([ownVariant]);
      },
    );
  });

  // Review finding: isPrecisionOnlyExtension (the DR-125 carve-out in
  // isSuffixCompatible) had no test documenting its accepted behavior in
  // either direction — only the rejection side was covered above via the
  // nginx matrix's "-alpine-perl"/"-perl" variants. Pin the intended
  // behavior explicitly so a future change to isPrecisionOnlyExtension is a
  // deliberate decision, not an accidental regression:
  //
  //   DR-125: letters change the variant, digits and dots refine it. Both
  //   directions of digit refinement are accepted — a less-precise reference
  //   accepts a more-precise candidate ("-alpine" -> "-alpine3.21") and a
  //   more-precise reference accepts a less-precise candidate ("-alpine3.21"
  //   -> "-alpine"), since neither introduces a new letter-based variant.
  //
  //   Trade-off recorded on the roadmap as DR-128: this same rule means a
  //   "-cuda" reference accepts a "-cuda12" candidate, treating a CUDA major
  //   version as a precision suffix rather than a distinct variant.
  describe('digit precision inside a variant is treated as precision, not a new variant (DR-125)', () => {
    test('reference "1.2.0-alpine" accepts a more precise "1.3.0-alpine3.21" candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpine3.21'], log);

      expect(result.tags).toEqual(['1.3.0-alpine3.21']);
    });

    test('reference "1.2.0-alpine3.20" accepts the same-precision-shape "1.3.0-alpine3.21" candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine3.20', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine3.20', '1.3.0-alpine3.21'], log);

      expect(result.tags).toEqual(['1.3.0-alpine3.21']);
    });

    test('reference "1.2.0-alpine3.21" accepts a less precise "1.3.0-alpine" candidate (reverse direction)', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine3.21', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine3.21', '1.3.0-alpine'], log);

      expect(result.tags).toEqual(['1.3.0-alpine']);
    });

    test('reference "1.2.0-alpine" rejects the different-variant "1.3.0-alpine-perl" candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpine-perl'], log);

      expect(result.tags).toEqual([]);
    });

    test('reference "1.2.0-alpine" rejects the different-variant "1.3.0-alpineperl" candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpineperl'], log);

      expect(result.tags).toEqual([]);
    });

    test('reference "1.2.0-alpine" rejects the punctuation-only "1.3.0-alpine." candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpine.'], log);

      expect(result.tags).toEqual([]);
    });

    test('reference "1.2.0-alpine" rejects the punctuation-only "1.3.0-alpine.." candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpine..'], log);

      expect(result.tags).toEqual([]);
    });

    test('reference "1.2.0-alpine" still accepts the digit-precision "1.3.0-alpine.1" candidate', () => {
      const container = createContainer({
        image: { tag: { value: '1.2.0-alpine', semver: true } },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.0-alpine', '1.3.0-alpine.1'], log);

      expect(result.tags).toEqual(['1.3.0-alpine.1']);
    });
  });

  describe('Immich OpenVINO pinned-tag matrix (#498)', () => {
    const registryTags = ['v2.7.5-openvino', 'v3.0.2', 'v3.0.2-openvino'];

    test('strict mode reports the same-variant major as informational only', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v2.7.5-openvino',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, registryTags, log);

      expect(result.tags).toEqual([]);
      expect(result.insight).toEqual({ tag: 'v3.0.2-openvino', kind: 'major' });
    });

    test('loose mode makes only the same-variant major actionable', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v2.7.5-openvino',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, registryTags, log);

      expect(result.tags).toEqual(['v3.0.2-openvino']);
      expect(result.insight).toBeUndefined();
    });
  });

  // #498: sortSemverDescending() previously ranked by raw semver precedence, where
  // semver treats a suffix as a prerelease — so a bare "3.0.2" would outrank
  // "3.0.2-alpine" even for an "-alpine" reference. Fixed to prefer the candidate
  // whose suffix template exactly matches the reference's when numeric segments tie.
  test('actionable path sort prefers the exact-suffix-match candidate at the same numeric version (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3-alpine',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(
      container,
      ['1.2.3-alpine', '1.2.5-alpine3.21', '1.2.5-alpine'],
      log,
    );

    expect(result.tags[0]).toBe('1.2.5-alpine');
  });

  // #498: when the current tag itself has no numeric shape (e.g. a rolling
  // alias like "nightly"), sortSemverDescending has no reference suffix
  // template to tie-break against, so numeric-segment ties fall through to
  // plain semver ordering unchanged.
  test('falls back to plain semver ordering for numeric-segment ties when the current tag has no numeric shape (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['v1.0.0-rc1', 'v1.0.0-rc2'], log);

    expect(result.tags[0]).toBe('v1.0.0-rc2');
  });

  // #498: mirrors the exact-suffix-match test above with the exact-match
  // candidate appearing first in tag order instead of second. Array.sort's
  // comparator argument order depends on element position, so this exercises
  // the branch of the tie-break that the other ordering does not reach.
  test('actionable path sort prefers the exact-suffix-match candidate regardless of input tag order (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: '1.2.3-alpine',
          semver: true,
        },
      },
      tagFamily: 'strict',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(
      container,
      ['1.2.3-alpine', '1.2.5-alpine', '1.2.5-alpine3.21'],
      log,
    );

    expect(result.tags[0]).toBe('1.2.5-alpine');
  });

  // #498: a fallback-path (non-semver current tag + includeTags) candidate
  // pair with different numeric-segment counts exercises the missing-segment
  // "?? '0'" padding in compareNumericSegmentsDescending — the family filter
  // that normally guarantees equal segment counts does not apply here.
  test('pads missing numeric segments as 0 when comparing candidates of different precision (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['v1.2.3', 'v1.2'], log);

    expect(result.tags[0]).toBe('v1.2.3');
  });

  // #498: mirrors the padding test above with the shorter-precision tag
  // first in input order instead of second, exercising the '?? 0' fallback
  // for the other comparator argument (see the input-order note above).
  test('pads missing numeric segments as 0 regardless of which candidate is shorter (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['v1.2', 'v1.2.3'], log);

    expect(result.tags[0]).toBe('v1.2.3');
  });

  // #498: a transform formula can mangle a tag into a string containing an
  // embedded newline. getNumericTagShapeFromTransformedTag defensively
  // refuses such strings (returns null) while the app's semver parser still
  // recovers a version via its coerce() fallback, so filterSemverOnly still
  // admits the tag. sortSemverDescending must fall back to plain semver
  // comparison rather than crash when a candidate's shape is null.
  test('falls back to plain semver comparison when a transform mangles a tag beyond shape parsing (#498)', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
      transformTags: '(.+) => $1\nx',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const result = getTagCandidates(container, ['v1.2.3', 'v5.0.0'], log);

    expect(result.tags[0]).toBe('v5.0.0');
  });

  test('keeps semver-equal tags tied (stable order) when the plain semver fallback ranks them', () => {
    const container = createContainer({
      image: {
        tag: {
          value: 'nightly',
          semver: false,
        },
      },
      includeTags: '^v',
      transformTags: '(.+) => $1\nx',
    });
    const log = { warn: vi.fn(), debug: vi.fn() };

    const forward = getTagCandidates(container, ['v1.2.3', 'v1.2.3.0', 'v5.0.0'], log);
    const reversed = getTagCandidates(container, ['v1.2.3.0', 'v1.2.3', 'v5.0.0'], log);

    const lowerFirst = getTagCandidates(container, ['v1.2.3', 'v5.0.0'], log);
    const higherFirst = getTagCandidates(container, ['v5.0.0', 'v1.2.3'], log);

    expect(lowerFirst.tags).toEqual(['v5.0.0', 'v1.2.3']);
    expect(higherFirst.tags).toEqual(['v5.0.0', 'v1.2.3']);
    expect(forward.tags).toEqual(['v5.0.0', 'v1.2.3', 'v1.2.3.0']);
    expect(reversed.tags).toEqual(['v5.0.0', 'v1.2.3.0', 'v1.2.3']);
  });

  describe('pin-gate informational insight (#498)', () => {
    test('computes the informational insight tag for a pinned specific-precision tag', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.13.4', 'v1.14.0', 'v1.46.1'], log);

      expect(result.tags).toEqual([]);
      expect(result.insight).toEqual({ tag: 'v1.46.1', kind: 'minor' });
    });

    test('allows a cross-major jump — that is the whole point of the informational channel', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.13.3', '2.0.0'], log);

      expect(result.insight).toEqual({ tag: '2.0.0', kind: 'major' });
    });

    test('never crosses the suffix/variant boundary — bare candidate is rejected for a suffixed pin', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '2.7.5-openvino',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['2.7.5-openvino', '2.7.6-openvino', '3.0.2-openvino', '3.0.2'],
        log,
      );

      expect(result.insight).toEqual({ tag: '3.0.2-openvino', kind: 'major' });
    });

    test('prefers the exact-suffix-match candidate over a merely-compatible one at the same version', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.2.3-alpine',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['1.2.3-alpine', '1.2.5-alpine3.21', '1.2.5-alpine'],
        log,
      );

      expect(result.insight).toEqual({ tag: '1.2.5-alpine', kind: 'patch' });
    });

    test('omits insight when no strictly-newer same-family candidate exists', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.13.3', '1.13.2'], log);

      expect(result.insight).toBeUndefined();
    });

    test('is never computed for the floating pin gate', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '16-alpine',
            semver: true,
            tagPrecision: 'floating',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['16-alpine', '17-alpine'], log);

      expect(result.insight).toBeUndefined();
    });

    test('is skipped entirely when the computeInsight flag is false (opt-out)', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.13.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.13.3', 'v1.46.1'], log, false);

      expect(result.tags).toEqual([]);
      expect(result.insight).toBeUndefined();
    });

    // #498: isSuffixCompatible() previously rejected every bare candidate
    // whenever the reference had a suffix, so a prerelease pin (e.g.
    // "1.5.2-rc.1") could never see its own GA release ("1.5.2") — and worse,
    // with both an older prerelease and a newer prerelease of the *next*
    // release in the registry, it would surface the wrong one while hiding
    // the GA it should have shown. Fixed narrowly: a bare candidate is now
    // accepted only when the reference suffix is a conventional prerelease
    // identifier (isPrereleaseSuffix) — variant suffixes are unaffected.
    describe('prerelease-pinned tags see their own GA release (#498)', () => {
      test('a prerelease pin sees its own bare GA release as insight', () => {
        const container = createContainer({
          image: {
            tag: {
              value: '1.5.2-rc.1',
              semver: true,
              tagPrecision: 'specific',
            },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['1.5.2-rc.1', '1.5.2'], log);

        // diffSemver('1.5.2-rc.1', '1.5.2') reports 'patch' (semver treats
        // resolving a prerelease to its release as a patch-level change here
        // since the core version doesn't change) — toPinInfoKind maps that
        // straight through.
        expect(result.insight).toEqual({ tag: '1.5.2', kind: 'patch' });
      });

      test('a same-template prerelease progression still wins over the bare GA of an older release', () => {
        const container = createContainer({
          image: {
            tag: {
              value: '1.5.2-rc.1',
              semver: true,
              tagPrecision: 'specific',
            },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['1.5.2-rc.1', '1.5.2-rc.2'], log);

        expect(result.insight).toEqual({ tag: '1.5.2-rc.2', kind: 'patch' });
      });

      test('a variant-suffixed pin still never gets a bare candidate as insight — the widening is prerelease-only', () => {
        const container = createContainer({
          image: {
            tag: {
              value: 'v2.7.5-openvino',
              semver: true,
              tagPrecision: 'specific',
            },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['v2.7.5-openvino', 'v3.0.2'], log);

        expect(result.insight).toBeUndefined();
      });

      test('a bare-tag pin still never gets a suffixed candidate as insight', () => {
        const container = createContainer({
          image: {
            tag: {
              value: '1.5.2',
              semver: true,
              tagPrecision: 'specific',
            },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['1.5.2', '1.6.0-rc.1'], log);

        expect(result.insight).toBeUndefined();
      });
    });

    // #501: the #498 prerelease->GA widening in isSuffixCompatible() must be
    // scoped to the informational insight path only. A container pinned to a
    // prerelease tag with dd.tag.family=loose (or an includeTags filter) can
    // reach the same isSuffixCompatible() check via the *actionable* path
    // (isSemverFamilyMatch -> shouldIncludeSemverCandidate), which must never
    // treat a bare GA release as an actionable update candidate — only the
    // insight badge is allowed to surface it.
    describe('prerelease->GA widening does not leak into the actionable path (#501)', () => {
      test('actionable candidates exclude the bare GA release but still include a newer same-template prerelease', () => {
        const container = createContainer({
          image: {
            tag: {
              value: '1.5.2-rc.1',
              semver: true,
              tagPrecision: 'specific',
            },
          },
          tagFamily: 'loose',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['1.5.2', '1.5.3-rc.1'], log);

        expect(result.tags).toContain('1.5.3-rc.1');
        expect(result.tags).not.toContain('1.5.2');
      });
    });

    // #498 (nit): when the current tag's transformed value has no derivable
    // numeric shape (here via a transform that mangles it beyond shape
    // parsing, same trick as the actionable-path coverage above), the
    // same-core guard has nothing to compare against and must not filter —
    // candidates pass through unchanged.
    test('does not filter insight candidates when the current tag has no numeric shape', () => {
      const container = createContainer({
        image: {
          tag: {
            value: 'v1.2.3',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
        transformTags: '(.+) => $1\nx',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.2.3', 'v1.3.0'], log);

      expect(result.insight).toEqual({ tag: 'v1.3.0', kind: 'minor' });
    });

    // #498 (nit): a candidate whose numeric core matches the current tag's
    // and whose suffix merely grows more *precise* (e.g. "-alpine" ->
    // "-alpine3.21") is the same version described more specifically, not a
    // newer one. Without this guard, semver's lexical prerelease-string
    // comparison ("alpine3.21" > "alpine") fabricated a "newer patch".
    test('same-core suffix-precision growth is not reported as an insight', () => {
      const container = createContainer({
        image: {
          tag: {
            value: '1.2.3-alpine',
            semver: true,
            tagPrecision: 'specific',
          },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.2.3-alpine', '1.2.3-alpine3.21'], log);

      expect(result.insight).toBeUndefined();
    });

    // #498: the pin gate's digest-disabled noUpdateReason must not contradict
    // a rendered updateInsight badge. When an insight will still be shown,
    // the wording is narrowed to "no actionable update detection" rather than
    // claiming no update detection of any kind is running.
    describe('digest-disabled noUpdateReason wording stays accurate alongside insight (#498)', () => {
      test('keeps the original stronger wording when the insight is also disabled (opt-out)', () => {
        const container = createContainer({
          image: {
            tag: { value: 'v1.13.3', semver: true, tagPrecision: 'specific' },
            digest: { watch: false },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['v1.13.3', 'v1.46.1'], log, false);

        expect(result.insight).toBeUndefined();
        expect(result.noUpdateReason).toContain('digest watching is disabled');
        expect(result.noUpdateReason).toContain('no update detection is running');
        expect(result.noUpdateReason).not.toContain('actionable');
      });

      test('keeps the original stronger wording when no insight candidate exists', () => {
        const container = createContainer({
          image: {
            tag: { value: 'v1.13.3', semver: true, tagPrecision: 'specific' },
            digest: { watch: false },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['v1.13.3', 'v1.13.2'], log);

        expect(result.insight).toBeUndefined();
        expect(result.noUpdateReason).toContain('no update detection is running');
        expect(result.noUpdateReason).not.toContain('actionable');
      });

      test('narrows the wording to "no actionable update detection" when an insight is still shown', () => {
        const container = createContainer({
          image: {
            tag: { value: 'v1.13.3', semver: true, tagPrecision: 'specific' },
            digest: { watch: false },
          },
          tagFamily: 'strict',
        });
        const log = { warn: vi.fn(), debug: vi.fn() };

        const result = getTagCandidates(container, ['v1.13.3', 'v1.46.1'], log);

        expect(result.insight).toEqual({ tag: 'v1.46.1', kind: 'minor' });
        expect(result.noUpdateReason).toContain('digest watching is disabled');
        expect(result.noUpdateReason).toContain('no actionable update detection is running');
        expect(result.noUpdateReason).toContain('still shown for information');
      });
    });
  });

  // #918: LinuxServer.io-style images embed a per-build counter in an
  // otherwise-identical suffix (e.g. "-ls101"). Generic semver treats that
  // suffix as a prerelease identifier and compares it lexically (ASCII), so
  // "ls101" < "ls99" — the reported bug suggested an older build as an
  // "update". The pyload-ng pair additionally has a python-style prerelease
  // token ("dev101") ahead of the counter, and the sonarr pair has a
  // 4-component version core ("4.0.19.2979") that falls outside semver
  // entirely — the library's loose-mode cleanup mis-splits its digits
  // asymmetrically against its own coerce() fallback, comparing two
  // differently-corrupted cores. Fixed by comparing the version-core numeric
  // segments first, then — only when they tie and the suffix templates match
  // exactly — the suffix's own embedded numeric counters, both numerically.
  describe('#918: numeric-counter suffix comparison (LinuxServer.io downgrade)', () => {
    test('nzbhydra2: "-ls101" is not outranked by the lexically-smaller "-ls99"', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v8.9.0-ls101', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v8.9.0-ls101', 'v8.9.0-ls99'], log);

      expect(result.tags).toEqual([]);
    });

    test('pyload-ng: "dev101-ls250" is not outranked by the lexically-smaller "dev99-ls235"', () => {
      const container = createContainer({
        image: {
          tag: { value: '0.5.0b3.dev101-ls250', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['0.5.0b3.dev101-ls250', '0.5.0b3.dev99-ls235'],
        log,
      );

      expect(result.tags).toEqual([]);
    });

    test('sonarr: 4-component core "4.0.19.2979-ls322" is not outranked by "4.0.9.2244-ls257"', () => {
      const container = createContainer({
        image: {
          tag: { value: '4.0.19.2979-ls322', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['4.0.19.2979-ls322', '4.0.9.2244-ls257'], log);

      expect(result.tags).toEqual([]);
    });

    test('a genuinely higher build counter is still accepted as an update', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v8.9.0-ls101', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['v8.9.0-ls101', 'v8.9.0-ls99', 'v8.9.0-ls105'],
        log,
      );

      expect(result.tags).toEqual(['v8.9.0-ls105']);
    });

    test('a genuinely higher 4-component core is still accepted as an update', () => {
      const container = createContainer({
        image: {
          tag: { value: '4.0.9.2244-ls257', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['4.0.9.2244-ls257', '4.0.19.2979-ls322'], log);

      expect(result.tags).toEqual(['4.0.19.2979-ls322']);
    });

    test('the pin-gate insight badge does not surface the same downgrade under default strict family policy', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v8.9.0-ls101', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v8.9.0-ls101', 'v8.9.0-ls99'], log);

      expect(result.tags).toEqual([]);
      expect(result.insight).toBeUndefined();
    });

    test('the pin-gate insight badge still surfaces a genuinely higher build counter', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v8.9.0-ls101', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'strict',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v8.9.0-ls101', 'v8.9.0-ls105'], log);

      expect(result.insight).toEqual({ tag: 'v8.9.0-ls105', kind: 'patch' });
    });

    test('two exact-template candidates sort by their numeric counter, not lexically', () => {
      // "ls9" sorts lexically ahead of "ls10" under generic semver (the '9'
      // byte is greater than the '1' byte at the first differing position),
      // even though 10 > 9 numerically. Both are genuine updates over the
      // current tag; the winner must be the numerically higher one.
      const container = createContainer({
        image: {
          tag: { value: 'v1.0.0-ls1', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.0.0-ls1', 'v1.0.0-ls9', 'v1.0.0-ls10'], log);

      expect(result.tags).toEqual(['v1.0.0-ls10', 'v1.0.0-ls9']);
    });

    // #921: getSuffixDigitRuns/compareNumericSegmentsDescending used
    // Number.parseInt on the digit run before comparing. Above
    // Number.MAX_SAFE_INTEGER, two distinct digit strings can parse to the
    // same double (float precision loss), so compareByNumericShape reports a
    // tie and isGreaterCandidateTag rejects a candidate that is genuinely
    // higher. Fixed by comparing the digit-run strings themselves (length
    // first, then lexically) instead of parsing them to Number at all.
    test('#921: a higher suffix counter above Number.MAX_SAFE_INTEGER is still recognized as an update', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v1.0.0-ls9007199254740992', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(
        container,
        ['v1.0.0-ls9007199254740992', 'v1.0.0-ls9007199254740993'],
        log,
      );

      expect(result.tags).toEqual(['v1.0.0-ls9007199254740993']);
    });

    // #921: proves the comparison is length-first, not naive lexical — "9"
    // sorts lexically ahead of "10" (byte '9' > byte '1'), so a purely
    // lexical string compare would rank ls9 above ls10 despite 10 > 9.
    test('#921: a suffix counter with more digits ranks higher than a shorter one (ls9 vs ls10)', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v1.0.0-ls9', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.0.0-ls9', 'v1.0.0-ls10'], log);

      expect(result.tags).toEqual(['v1.0.0-ls10']);
    });

    // #921: leading zeros must keep comparing equal to their stripped form,
    // matching the pre-existing Number.parseInt('007', 10) === 7 behavior.
    test('#921: a suffix counter with a leading zero compares equal to its stripped-zero counterpart', () => {
      const container = createContainer({
        image: {
          tag: { value: 'v1.0.0-ls007', semver: true, tagPrecision: 'specific' },
        },
        tagFamily: 'loose',
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['v1.0.0-ls007', 'v1.0.0-ls7'], log);

      expect(result.tags).toEqual([]);
    });

    test('falls back to legacy semver comparison when the current tag has no numeric shape at all', () => {
      // Defensive fallback: when the reference tag has no derivable numeric
      // shape, the numeric-counter comparison cannot apply (there is nothing
      // to compare against) and the existing semver-based check runs
      // unchanged — which itself never treats "latest" as comparable, so no
      // candidate is ever reported greater.
      const container = createContainer({
        image: {
          tag: { value: 'latest', semver: true },
        },
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      const result = getTagCandidates(container, ['1.0.0'], log);

      expect(result.tags).toEqual([]);
    });

    test('does not crash when only the candidate has no numeric shape (newline-mangled transform)', () => {
      // The current tag has a normal numeric shape, but a transform can
      // selectively mangle just a candidate tag beyond shape parsing (same
      // technique as the #498 coverage above). This exercises the defensive
      // null-candidate-shape side of the numeric-counter comparison (it must
      // decline rather than throw); the shape-mangled candidate is separately
      // rejected by the pre-existing family-match gate regardless of this
      // comparison's outcome, since a null candidate shape can never satisfy
      // isSemverFamilyMatch's segment-count check against a non-null
      // reference.
      const container = createContainer({
        image: {
          tag: { value: 'v1.2.3', semver: true },
        },
        transformTags: `${String.raw`^v5\.(.+)$ => v5.$1`}\nx`,
      });
      const log = { warn: vi.fn(), debug: vi.fn() };

      expect(() => getTagCandidates(container, ['v1.2.3', 'v5.0.0'], log)).not.toThrow();
    });
  });
});

describe('isPrereleaseSuffix (#498)', () => {
  test.each([
    ['-rc.1', true],
    ['-rc1', true],
    ['rc', true],
    ['-beta2', true],
    ['-alpha', true],
    ['-PRE', true],
    ['-RC.3', true],
    ['-preview.4', true],
    ['-dev', true],
    ['-next.1', true],
    ['-canary', true],
    ['-snapshot.20260101', true],
    ['-openvino', false],
    ['-cuda', false],
    ['-alpine3.19', false],
    ['-ls132', false],
    ['-bookworm', false],
    ['', false],
  ])('isPrereleaseSuffix(%s) → %s', (suffix, expected) => {
    expect(isPrereleaseSuffix(suffix)).toBe(expected);
  });
});

describe('include-filter recovery never offers downgrades (#1499)', () => {
  const makeLog = () => ({ warn: vi.fn(), debug: vi.fn() });

  test('does not offer older matching tags when the current tag is newer than the whole include family', () => {
    const container = createContainer({
      image: { tag: { value: '30.0.17', semver: true } },
      includeTags: '^27\\.\\d+\\.\\d+$',
    });
    const log = makeLog();

    const result = getTagCandidates(
      container,
      ['27.1.11', '27.1.10', '28.0.14', '30.0.17', '31.0.0'],
      log,
    );

    expect(result.tags).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('no newer tag matching it was found'),
    );
  });

  test('still moves a container into the include family when a newer matching tag exists', () => {
    const container = createContainer({
      image: { tag: { value: 'v1.2.3', semver: true } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagFamily: 'loose',
    });
    const log = makeLog();

    const result = getTagCandidates(container, ['1.2.2', '1.2.3', '1.2.4', '1.3.0'], log);

    expect(result.tags[0]).toBe('1.3.0');
    expect(result.tags).toEqual(['1.3.0', '1.2.4']);
  });

  test('does not offer a tag with the same numeric core as the current tag', () => {
    const container = createContainer({
      image: { tag: { value: 'v1.2.3', semver: true } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagFamily: 'loose',
    });
    const log = makeLog();

    const result = getTagCandidates(container, ['1.2.3', '1.2.2'], log);

    expect(result.tags).toEqual([]);
  });

  test('compares transformed values in recovery mode', () => {
    const container = createContainer({
      image: { tag: { value: 'v30.0.17', semver: true } },
      includeTags: '^release-27\\.\\d+\\.\\d+$',
      transformTags: '^(?:v|release-)(\\d+\\.\\d+\\.\\d+)$ => $1',
      tagFamily: 'loose',
    });
    const log = makeLog();

    expect(getTagCandidates(container, ['release-27.1.11', 'release-29.0.0'], log).tags).toEqual(
      [],
    );
    expect(getTagCandidates(container, ['release-27.1.11', 'release-31.0.0'], log).tags).toEqual(
      [],
    );

    const upgradeContainer = createContainer({
      image: { tag: { value: 'v30.0.17', semver: true } },
      includeTags: '^release-\\d+\\.\\d+\\.\\d+$',
      transformTags: '^(?:v|release-)(\\d+\\.\\d+\\.\\d+)$ => $1',
      tagFamily: 'loose',
    });
    expect(
      getTagCandidates(upgradeContainer, ['release-29.0.0', 'release-31.0.0'], log).tags,
    ).toEqual(['release-31.0.0']);
  });

  test('offers nothing when the current tag has no numeric shape to compare', () => {
    const container = createContainer({
      image: { tag: { value: 'latest', semver: true } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagFamily: 'loose',
    });
    const log = makeLog();

    expect(getTagCandidates(container, ['1.2.3'], log).tags).toEqual([]);
  });

  test('reports the greater counter as applied in recovery mode', () => {
    const container = createContainer({
      image: { tag: { value: 'v1.2.3', semver: true } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagFamily: 'loose',
    });
    const log = makeLog();

    getTagCandidates(container, ['1.2.2', '1.2.4'], log);

    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('greater=1'));
  });

  describe('rejected major/minor lines', () => {
    const log = () => ({ warn: vi.fn(), debug: vi.fn() });
    const tags = ['2.0.1', '2.0.2', '2.1.0', '3.0.0', '3.1.0', '4.0.0', '4.1.0'];

    test('a rejected major leaves older patches and the next newer line on offer', () => {
      const container = createContainer({
        image: { tag: { value: '2.0.0', semver: true } },
        updatePolicy: { skipTags: ['major:3'] },
      });

      const result = getTagCandidates(container, tags, log());

      expect(result.tags).toEqual(['4.1.0', '4.0.0', '2.1.0', '2.0.2', '2.0.1']);
    });

    test('a rejected minor drops only that X.Y line', () => {
      const container = createContainer({
        image: { tag: { value: '2.0.0', semver: true } },
        updatePolicy: { skipTags: ['minor:3.0'] },
      });

      const result = getTagCandidates(container, tags, log());

      expect(result.tags).toEqual(['4.1.0', '4.0.0', '3.1.0', '2.1.0', '2.0.2', '2.0.1']);
    });

    test('offers nothing newer when the only newer line is rejected', () => {
      const container = createContainer({
        image: { tag: { value: '3.0.0', semver: true } },
        updatePolicy: { skipTags: ['major:3', 'major:4'] },
      });

      expect(getTagCandidates(container, tags, log()).tags).toEqual([]);
    });

    test('judges lines on the transformed tag', () => {
      const container = createContainer({
        image: { tag: { value: 'rel-2.0.0', semver: true } },
        transformTags: '^rel-(.*)$ => $1',
        updatePolicy: { skipTags: ['major:3'] },
      });

      const result = getTagCandidates(
        container,
        ['rel-2.0.1', 'rel-3.0.0', 'rel-4.0.0', 'latest'],
        log(),
      );

      expect(result.tags).toEqual(['rel-4.0.0', 'rel-2.0.1']);
    });

    test('exact skip entries still do not change which candidate is selected', () => {
      const container = createContainer({
        image: { tag: { value: '2.0.0', semver: true } },
        updatePolicy: { skipTags: ['4.1.0'] },
      });

      expect(getTagCandidates(container, tags, log()).tags[0]).toBe('4.1.0');
    });

    test('non-semver current tags with an include filter ignore line entries on non-semver tags', () => {
      const container = createContainer({
        image: { tag: { value: 'stable', semver: false } },
        includeTags: '^\\d',
        updatePolicy: { skipTags: ['major:3'] },
      });

      const result = getTagCandidates(container, ['2.0.0', '3.0.0', '3.1.0'], log());

      expect(result.tags).toEqual(['2.0.0']);
    });
  });
});

describe('running-version ceilings (dd.tag.ceiling)', () => {
  const makeLog = () => ({ warn: vi.fn(), debug: vi.fn() });
  const tags = ['1.2.3', '1.2.4', '1.3.0', '1.9.9', '2.0.0', '2.1.0', '3.0.0'];

  function ceilingContainer(overrides: Record<string, unknown> = {}) {
    return createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      tagFamily: 'loose',
      ...overrides,
    });
  }

  test('without a ceiling every higher tag is offered', () => {
    const result = getTagCandidates(ceilingContainer(), tags, makeLog());
    expect(result.tags).toEqual(['3.0.0', '2.1.0', '2.0.0', '1.9.9', '1.3.0', '1.2.4']);
  });

  test('major ceiling stays inside the running major', () => {
    const result = getTagCandidates(ceilingContainer({ tagCeiling: 'major' }), tags, makeLog());
    expect(result.tags).toEqual(['1.9.9', '1.3.0', '1.2.4']);
  });

  test('minor ceiling stays inside the running major.minor', () => {
    const result = getTagCandidates(ceilingContainer({ tagCeiling: 'minor' }), tags, makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  test('ceiling value is case and whitespace tolerant', () => {
    const result = getTagCandidates(ceilingContainer({ tagCeiling: ' Minor ' }), tags, makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  test('ceiling is evaluated on the transformed tag', () => {
    const container = ceilingContainer({
      image: { tag: { value: 'release-1.2.3', semver: true } },
      transformTags: '^release-(.*)$ => $1',
      tagCeiling: 'minor',
    });
    const result = getTagCandidates(
      container,
      ['release-1.2.4', 'release-1.3.0', 'release-2.0.0'],
      makeLog(),
    );
    expect(result.tags).toEqual(['release-1.2.4']);
  });

  test('ceiling composes with strict family matching', () => {
    const container = ceilingContainer({
      image: { tag: { value: '1.2.3-alpine', semver: true } },
      tagFamily: 'strict',
      includeTags: '^\\d',
      tagCeiling: 'major',
    });
    const result = getTagCandidates(
      container,
      ['1.2.4-alpine', '1.9.0-alpine', '1.9.0-slim', '2.0.0-alpine', '1.9.5'],
      makeLog(),
    );
    expect(result.tags).toEqual(['1.9.0-alpine', '1.2.4-alpine']);
  });

  test('ceiling composes with prefixes', () => {
    const container = ceilingContainer({
      image: { tag: { value: 'v1.2.3', semver: true } },
      tagCeiling: 'major',
    });
    const result = getTagCandidates(container, ['v1.2.4', 'v2.0.0'], makeLog());
    expect(result.tags).toEqual(['v1.2.4']);
  });

  test('candidate without enough segments is rejected under a minor ceiling', () => {
    const container = ceilingContainer({ tagCeiling: 'minor' });
    const result = getTagCandidates(container, ['1', '1.2.4'], makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  test('invalid ceiling warns and is ignored', () => {
    const log = makeLog();
    const result = getTagCandidates(ceilingContainer({ tagCeiling: 'patch' }), tags, log);
    expect(result.tags).toContain('3.0.0');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid tag ceiling "patch"'));
  });

  test('blank ceiling is treated as unset without a warning', () => {
    const log = makeLog();
    const result = getTagCandidates(ceilingContainer({ tagCeiling: '  ' }), tags, log);
    expect(result.tags).toContain('3.0.0');
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('non-semver running tag cannot apply the ceiling: ignored and logged once at debug', () => {
    const container = createContainer({
      image: { name: 'ceiling/nonsemver', tag: { value: 'latest', semver: false } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagCeiling: 'major',
    });
    const log = makeLog();
    const first = getTagCandidates(container, ['1.0.0', '2.0.0'], log);
    getTagCandidates(container, ['1.0.0', '2.0.0'], log);
    expect(first.tags).toEqual(['2.0.0', '1.0.0']);
    const ignored = log.debug.mock.calls.filter(([message]) =>
      String(message).includes('dd.tag.ceiling=major ignored'),
    );
    expect(ignored).toHaveLength(1);
  });

  test('too few segments for a minor ceiling is ignored', () => {
    const container = ceilingContainer({
      image: { name: 'ceiling/short', tag: { value: '1', semver: true } },
      tagCeiling: 'minor',
    });
    const log = makeLog();
    const result = getTagCandidates(container, ['2', '3'], log);
    expect(result.tags).toEqual(['3', '2']);
  });

  test('debug is optional on the logger', () => {
    const container = createContainer({
      image: { name: 'ceiling/nodebug', tag: { value: 'latest', semver: false } },
      includeTags: '^\\d',
      tagCeiling: 'major',
    });
    expect(() => getTagCandidates(container, ['1.0.0'], { warn: vi.fn() })).not.toThrow();
  });

  test('the once-log set resets when it reaches capacity', () => {
    const log = makeLog();
    for (let i = 0; i < 1005; i += 1) {
      getTagCandidates(
        createContainer({
          image: { name: `ceiling/flood-${i}`, tag: { value: 'latest', semver: false } },
          includeTags: '^\\d',
          tagCeiling: 'major',
        }),
        ['1.0.0'],
        log,
      );
    }
    expect(log.debug.mock.calls.length).toBe(1005);
  });

  test('ceiling also bounds the pin-gate insight', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true, tagPrecision: 'specific' } },
      tagFamily: 'strict',
      tagCeiling: 'major',
    });
    const result = getTagCandidates(container, ['2.0.0', '1.4.0'], makeLog());
    expect(result.insight).toEqual({ tag: '1.4.0', kind: 'minor' });
  });
});

describe('required upgrade stops (dd.tag.stops)', () => {
  const makeLog = () => ({ warn: vi.fn(), debug: vi.fn() });
  const nextcloudTags = ['26.0.13', '27.0.2', '27.1.11', '28.0.0', '28.0.14', '29.0.0', '30.0.4'];

  function stopsContainer(overrides: Record<string, unknown> = {}) {
    return createContainer({
      image: { name: 'stops/nextcloud', tag: { value: '26.0.5', semver: true } },
      tagFamily: 'loose',
      ...overrides,
    });
  }

  test('never jumps past the next stop (Nextcloud one major at a time)', () => {
    const result = getTagCandidates(
      stopsContainer({ tagStops: '27,28,29,30' }),
      nextcloudTags,
      makeLog(),
    );
    expect(result.tags).toEqual(['27.1.11', '27.0.2', '26.0.13']);
  });

  test('advances to the following stop once the running version reaches one', () => {
    const result = getTagCandidates(
      stopsContainer({
        image: { name: 'stops/nextcloud', tag: { value: '27.0.2', semver: true } },
        tagStops: '27,28,29,30',
      }),
      nextcloudTags,
      makeLog(),
    );
    expect(result.tags).toEqual(['28.0.14', '28.0.0', '27.1.11']);
  });

  test('offers everything once past the last stop', () => {
    const result = getTagCandidates(
      stopsContainer({
        image: { name: 'stops/nextcloud', tag: { value: '29.0.0', semver: true } },
        tagStops: '27,28,29',
      }),
      nextcloudTags,
      makeLog(),
    );
    expect(result.tags).toEqual(['30.0.4']);
  });

  test.each([
    ['29.0.0', ['30.1.1', '30.0.9', '29.1.0']],
    ['30.0.0', ['31.1.0', '30.1.1', '30.0.9']],
  ])('rolling major advances one major from %s', (tag, expected) => {
    const log = makeLog();
    const result = getTagCandidates(
      stopsContainer({
        image: { name: 'stops/nextcloud', tag: { value: tag, semver: true } },
        tagStops: 'major',
      }),
      ['31.1.0', '30.0.9', '28.2.0', '32.1.0', '29.1.0', '30.1.1'],
      log,
    );
    expect(result.tags).toEqual(expected);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('rolling major never skips a missing next major', () => {
    const container = stopsContainer({
      image: { name: 'stops/nextcloud', tag: { value: '29.0.0', semver: true } },
      tagStops: 'major',
    });
    expect(getTagCandidates(container, ['31.0.0', '29.1.0'], makeLog()).tags).toEqual(['29.1.0']);
    expect(getTagCandidates(container, ['31.0.0'], makeLog()).tags).toEqual([]);
  });

  test('rolling major respects filters, transforms and ceilings', () => {
    const container = stopsContainer({
      image: { name: 'stops/nextcloud', tag: { value: 'rel-29.0.0', semver: true } },
      tagStops: 'major',
      transformTags: '^rel-(.*)$ => $1',
      includeTags: '^rel-',
      excludeTags: '^rel-30[.]2[.]0$',
    });
    const tags = ['rel-31.0.0', '30.3.0', 'rel-30.2.0', 'rel-30.1.0', 'rel-29.0.1'];
    expect(getTagCandidates(container, tags, makeLog()).tags).toEqual(['rel-30.1.0', 'rel-29.0.1']);
    expect(getTagCandidates({ ...container, tagCeiling: 'minor' }, tags, makeLog()).tags).toEqual([
      'rel-29.0.1',
    ]);
  });

  test('full-version stops cap at that exact version', () => {
    const gitlabTags = ['13.5.1', '13.8.7', '13.8.8', '13.8.9', '13.9.0', '13.12.15'];
    const result = getTagCandidates(
      stopsContainer({
        image: { name: 'stops/gitlab', tag: { value: '13.5.0', semver: true } },
        tagStops: '13.8.8,13.12.15',
      }),
      gitlabTags,
      makeLog(),
    );
    expect(result.tags).toEqual(['13.8.8', '13.8.7', '13.5.1']);
  });

  test('combines with a ceiling: both constraints apply', () => {
    const result = getTagCandidates(
      stopsContainer({ tagStops: '27,28', tagCeiling: 'minor' }),
      ['26.0.9', '26.1.0', '27.0.2'],
      makeLog(),
    );
    expect(result.tags).toEqual(['26.0.9']);
  });

  test('a ceiling that cannot apply does not drop the stop', () => {
    const result = getTagCandidates(
      stopsContainer({
        image: { name: 'stops/short', tag: { value: '26', semver: true } },
        tagStops: '27,28',
        tagCeiling: 'minor',
      }),
      ['26', '27', '28'],
      makeLog(),
    );
    expect(result.tags).toEqual(['27']);
  });

  test('invalid entries warn and valid ones still apply', () => {
    const log = makeLog();
    const result = getTagCandidates(stopsContainer({ tagStops: '27,latest' }), nextcloudTags, log);
    expect(result.tags).toEqual(['27.1.11', '27.0.2', '26.0.13']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('"latest"'));
  });

  test('only invalid entries leave candidates unchanged', () => {
    const log = makeLog();
    const result = getTagCandidates(stopsContainer({ tagStops: 'latest' }), nextcloudTags, log);
    expect(result.tags).toContain('30.0.4');
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('a non-semver running tag cannot apply stops: ignored and logged once at debug', () => {
    const container = createContainer({
      image: { name: 'stops/nonsemver', tag: { value: 'latest', semver: false } },
      includeTags: '^\\d+\\.\\d+\\.\\d+$',
      tagStops: '2',
    });
    const log = makeLog();
    const first = getTagCandidates(container, ['1.0.0', '3.0.0'], log);
    getTagCandidates(container, ['1.0.0', '3.0.0'], log);
    expect(first.tags).toEqual(['3.0.0', '1.0.0']);
    const ignored = log.debug.mock.calls.filter(([message]) =>
      String(message).includes('dd.tag.stops=2 ignored'),
    );
    expect(ignored).toHaveLength(1);
    expect(String(ignored[0][0])).not.toContain('dd.tag.ceiling');
  });
});

describe('running-version variables in include/exclude', () => {
  const makeLog = () => ({ warn: vi.fn(), debug: vi.fn() });
  const tags = ['1.2.3', '1.2.4', '1.3.0', '2.0.0', '1.2.5-alpine', '1.2.6-alpine', '1.2.7-slim'];

  test('${major} and ${minor} in include follow the running version', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      includeTags: '^${major}\\.${minor}\\.\\d+$',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, tags, makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  test('${patch} is substituted', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      includeTags: '^\\d+\\.\\d+\\.${patch}$',
      tagFamily: 'loose',
    });
    const log = makeLog();
    const result = getTagCandidates(container, ['1.2.3', '1.9.3', '1.9.4'], log);
    expect(result.tags).toEqual(['1.9.3']);
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('cannot supply'));
  });

  test('${flavor} keeps candidates in the running variant, and works in exclude', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3-alpine', semver: true } },
      includeTags: '-${flavor}$',
      excludeTags: '^${major}\\.${minor}\\.6',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, tags, makeLog());
    expect(result.tags).toEqual(['1.2.5-alpine']);
  });

  test('exclude variables follow the running version', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      excludeTags: '^${major}\\.',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, tags, makeLog());
    expect(result.tags).toEqual(['2.0.0']);
  });

  test('variables use the transformed running tag', () => {
    const container = createContainer({
      image: { tag: { value: 'build-1.2.3', semver: true } },
      transformTags: '^build-(.*)$ => $1',
      includeTags: '^build-${major}\\.${minor}\\.',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(
      container,
      ['build-1.2.3', 'build-1.2.4', 'build-1.3.0'],
      makeLog(),
    );
    expect(result.tags).toEqual(['build-1.2.4']);
  });

  test('a malicious running flavor cannot widen the filter', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3-.*', semver: true } },
      includeTags: '${flavor}$',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, ['1.2.4-alpine', '1.2.5-.*'], makeLog());
    expect(result.tags).toEqual(['1.2.5-.*']);
  });

  test('a malicious running flavor with alternation and anchors stays literal', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3-a|^', semver: true } },
      includeTags: '${flavor}',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, ['1.2.4-b', '1.2.5-zzz', '1.2.6-a|^'], makeLog());
    expect(result.tags).toEqual(['1.2.6-a|^']);
  });

  test('missing include variable fails safe: no candidates and a warning', () => {
    const container = createContainer({
      image: { tag: { value: 'latest', semver: false } },
      includeTags: '^${major}\\.',
    });
    const log = makeLog();
    const result = getTagCandidates(container, ['1.0.0', '2.0.0'], log);
    expect(result.tags).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('dd.tag.include "^${major}\\." uses ${major}'),
    );
  });

  test('missing patch on a two-segment running tag fails safe', () => {
    const container = createContainer({
      image: { tag: { value: '1.2', semver: true } },
      includeTags: '^1\\.2\\.${patch}',
      tagFamily: 'loose',
    });
    const log = makeLog();
    const result = getTagCandidates(container, ['1.2.5', '1.3.0'], log);
    expect(result.tags).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('uses ${patch}'));
  });

  test('missing flavor on a bare running tag fails safe', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      includeTags: '-${flavor}$',
      tagFamily: 'loose',
    });
    const log = makeLog();
    expect(getTagCandidates(container, ['1.2.4-alpine'], log).tags).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('uses ${flavor}'));
  });

  test('missing exclude variable fails safe: no candidates and a warning', () => {
    const container = createContainer({
      image: { tag: { value: 'latest', semver: false } },
      includeTags: '^\\d',
      excludeTags: '^${minor}',
    });
    const log = makeLog();
    const result = getTagCandidates(container, ['1.0.0'], log);
    expect(result.tags).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('dd.tag.exclude'));
  });

  test('filters without variables are untouched', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      includeTags: '^1\\.',
      excludeTags: 'x',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, ['1.2.4', '1.2.5x'], makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  test('variables and a ceiling can be combined', () => {
    const container = createContainer({
      image: { tag: { value: '1.2.3', semver: true } },
      includeTags: '^${major}\\.',
      tagCeiling: 'minor',
      tagFamily: 'loose',
    });
    const result = getTagCandidates(container, ['1.2.4', '1.3.0', '2.0.0'], makeLog());
    expect(result.tags).toEqual(['1.2.4']);
  });

  describe('release-maturity lookup with a leading-zero segment beyond the reference', () => {
    const log = { warn: vi.fn(), debug: vi.fn() };
    const lookup = (current: string, tags: string[]) =>
      getReleaseMaturityLookupCandidates(
        createContainer({ image: { tag: { value: current, semver: true } } }),
        tags,
        log,
      ).map((source) => source.tag);

    test('does not throw and excludes 1.2.3.04 for a three-segment reference', () => {
      expect(() => lookup('1.2.3', ['1.2.4', '1.2.3.04'])).not.toThrow();
      expect(lookup('1.2.3', ['1.2.4', '1.2.3.04'])).not.toContain('1.2.3.04');
      expect(lookup('1.2.3', ['1.2.4', '1.2.3.04'])).toContain('1.2.4');
    });

    test('does not throw and excludes 1.2.3.04 for a four-segment reference', () => {
      expect(() => lookup('1.2.3.4', ['1.2.3.5', '1.2.3.04'])).not.toThrow();
      expect(lookup('1.2.3.4', ['1.2.3.5', '1.2.3.04'])).not.toContain('1.2.3.04');
    });

    test('still accepts a zero-padded segment beyond the reference for CalVer', () => {
      expect(() => lookup('2025.11.1', ['2025.11.2', '2025.11.1.05'])).not.toThrow();
      expect(lookup('2025.11.1', ['2025.11.2', '2025.11.1.05'])).toContain('2025.11.2');
    });
  });
});
