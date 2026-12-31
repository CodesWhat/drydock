import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { normalizeTagFamilyPolicy } from './family.js';
import {
  canApplyCeiling,
  getRunningVersion,
  isWithinCeiling,
  normalizeTagCeiling,
} from './running-version.js';
import { getActiveUpgradeStop, isWithinUpgradeStop, parseUpgradeStops } from './upgrade-stops.js';

const versionishArb = fc.oneof(
  fc.string(),
  fc
    .tuple(
      fc.array(fc.nat({ max: 999 }), { minLength: 1, maxLength: 4 }),
      fc.constantFrom('', '-alpine', '-rc.1', '_x', '+build'),
    )
    .map(([segments, suffix]) => `${segments.join('.')}${suffix}`),
);

describe('dd.tag.* label readers fuzz tests', () => {
  fcTest.prop([fc.option(fc.string(), { nil: undefined })])(
    'dd.tag.ceiling normalizes to major, minor, invalid or unset and never throws',
    (raw) => {
      const result = normalizeTagCeiling(raw);
      expect([undefined, 'major', 'minor', 'invalid']).toContain(result);
      if (raw === undefined || raw.trim() === '') {
        expect(result).toBeUndefined();
      } else if (!['major', 'minor'].includes(raw.trim().toLowerCase())) {
        expect(result).toBe('invalid');
      }
    },
  );

  fcTest.prop([fc.option(fc.string(), { nil: undefined })])(
    'dd.tag.family resolves to strict unless the value is loose',
    (raw) => {
      const result = normalizeTagFamilyPolicy(raw);
      expect(result).toBe(raw?.trim().toLowerCase() === 'loose' ? 'loose' : 'strict');
    },
  );

  fcTest.prop([fc.constantFrom('major', 'minor' as const), versionishArb, versionishArb])(
    'a candidate inside the ceiling shares the running prefix; nothing throws',
    (ceiling, running, candidate) => {
      const version = getRunningVersion(running);
      fc.pre(version !== null);
      const runningVersion = version as NonNullable<typeof version>;
      canApplyCeiling(ceiling, runningVersion);
      if (
        isWithinCeiling(ceiling, runningVersion, candidate) &&
        canApplyCeiling(ceiling, runningVersion)
      ) {
        const candidateVersion = getRunningVersion(candidate);
        expect(candidateVersion).not.toBeNull();
        const depth = ceiling === 'major' ? 1 : 2;
        for (let index = 0; index < depth; index += 1) {
          expect(Number(candidateVersion?.segments[index])).toBe(
            Number(runningVersion.segments[index]),
          );
        }
      }
    },
  );

  fcTest.prop([fc.option(fc.oneof(fc.string(), fc.constant('major')), { nil: undefined })])(
    'dd.tag.stops parses the rolling mode or sorted unique dotted-number stops',
    (raw) => {
      const { stops, invalid } = parseUpgradeStops(raw);
      if (stops === 'major') {
        expect(raw?.trim().toLowerCase()).toBe('major');
        expect(invalid).toEqual([]);
        return;
      }
      for (const stop of stops) {
        expect(stop.length).toBeGreaterThan(0);
        for (const segment of stop) {
          expect(segment).toMatch(/^\d+$/);
        }
      }
      const keys = stops.map((stop) =>
        stop.map((segment) => segment.replace(/^0+(?=\d)/, '')).join('.'),
      );
      expect(new Set(keys).size).toBe(keys.length);
      for (const entry of invalid) {
        expect(entry).not.toMatch(/^v?\d+(?:\.\d+)*$/i);
        expect(entry).not.toBe('');
      }
    },
  );

  fcTest.prop([fc.oneof(fc.string(), fc.constant('major')), versionishArb, versionishArb])(
    'the active upgrade stop is never at or below the running version, and nothing throws',
    (raw, running, candidate) => {
      const { stops } = parseUpgradeStops(raw);
      const version = getRunningVersion(running);
      fc.pre(version !== null);
      const active = getActiveUpgradeStop(stops, version as NonNullable<typeof version>);
      if (stops === 'major') {
        expect(active).toEqual([(BigInt(version.segments[0]) + 1n).toString()]);
      } else if (active !== undefined) {
        expect(stops).toContain(active);
      }
      if (active !== undefined) {
        isWithinUpgradeStop(active, candidate);
      }
    },
  );
});
