import { isLocalBaseLookup, isPinGateGoverned, normalizeTagFamilyPolicy } from './family.js';

describe('tag/family', () => {
  describe('normalizeTagFamilyPolicy', () => {
    test('defaults to strict when the raw policy is undefined', () => {
      expect(normalizeTagFamilyPolicy(undefined)).toBe('strict');
    });

    test('defaults to strict when the raw policy is blank', () => {
      expect(normalizeTagFamilyPolicy('')).toBe('strict');
    });

    test('recognizes loose regardless of surrounding whitespace and case', () => {
      expect(normalizeTagFamilyPolicy('loose')).toBe('loose');
      expect(normalizeTagFamilyPolicy(' LOOSE ')).toBe('loose');
    });

    test('passes through an explicit strict value', () => {
      expect(normalizeTagFamilyPolicy('strict')).toBe('strict');
    });

    test('falls back to strict for invalid values', () => {
      expect(normalizeTagFamilyPolicy('garbage')).toBe('strict');
    });
  });

  describe('isPinGateGoverned', () => {
    test('is true for a specific-precision tag with no include filter and no tagFamily override', () => {
      expect(
        isPinGateGoverned({
          image: { tag: { tagPrecision: 'specific' } },
        }),
      ).toBe(true);
    });

    test('is false when an includeTags filter is set', () => {
      expect(
        isPinGateGoverned({
          includeTags: '^1\\..*$',
          image: { tag: { tagPrecision: 'specific' } },
        }),
      ).toBe(false);
    });

    test('is false when tagFamily is loose', () => {
      expect(
        isPinGateGoverned({
          tagFamily: 'loose',
          image: { tag: { tagPrecision: 'specific' } },
        }),
      ).toBe(false);
    });

    test('is false when tagPrecision is floating', () => {
      expect(
        isPinGateGoverned({
          image: { tag: { tagPrecision: 'floating' } },
        }),
      ).toBe(false);
    });

    test('is false when tagPrecision is absent', () => {
      expect(
        isPinGateGoverned({
          image: { tag: {} },
        }),
      ).toBe(false);
    });

    test('falls back to strict for an invalid tagFamily value, so the gate still governs', () => {
      expect(
        isPinGateGoverned({
          tagFamily: 'garbage',
          image: { tag: { tagPrecision: 'specific' } },
        }),
      ).toBe(true);
    });
  });

  describe('isLocalBaseLookup', () => {
    const local = (lookupImage?: string, isLocalImage = true) => ({
      image: {
        isLocalImage,
        registry: { lookupImage },
        tag: { tagPrecision: 'specific' as const },
      },
    });

    test('is true for a local image with an explicit lookup image', () => {
      expect(isLocalBaseLookup(local('library/nginx'))).toBe(true);
    });

    test('is false without a lookup image, with a blank one, or for a registry image', () => {
      expect(isLocalBaseLookup(local(undefined))).toBe(false);
      expect(isLocalBaseLookup(local('  '))).toBe(false);
      expect(isLocalBaseLookup(local('library/nginx', false))).toBe(false);
      expect(isLocalBaseLookup({ image: { tag: {} } })).toBe(false);
      expect(isLocalBaseLookup({ image: { isLocalImage: true, tag: {} } })).toBe(false);
    });

    test('lifts the pin gate for a local image with a lookup image only', () => {
      expect(isPinGateGoverned(local('library/nginx'))).toBe(false);
      expect(isPinGateGoverned(local(undefined))).toBe(true);
    });
  });
});
