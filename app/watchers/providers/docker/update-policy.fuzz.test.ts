import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import {
  MATURITY_MIN_AGE_DAYS_MAX,
  MATURITY_MIN_AGE_DAYS_MIN,
  MATURITY_RELEASE_FALLBACK_DAYS_MAX,
  MATURITY_SKIP_RELEASES_MAX,
} from '../../../model/maturity-policy.js';
import {
  ddUpdatePolicyMaturityMinAgeDays,
  ddUpdatePolicyMaturityMode,
  ddUpdatePolicyMaturityReleaseFallbackDays,
  ddUpdatePolicyMaturitySkipReleases,
  ddUpdatePolicySkipDigests,
  ddUpdatePolicySkipTags,
} from './label.js';
import { resolveDockerDeclarativeUpdatePolicy } from './update-policy.js';

const policyKeys = [
  ddUpdatePolicyMaturityMode,
  ddUpdatePolicyMaturityMinAgeDays,
  ddUpdatePolicyMaturitySkipReleases,
  ddUpdatePolicyMaturityReleaseFallbackDays,
  ddUpdatePolicySkipTags,
  ddUpdatePolicySkipDigests,
];

// Docker labels are string to string; values are arbitrary operator text.
const labelsArb = fc.dictionary(
  fc.oneof(fc.constantFrom(...policyKeys), fc.string()),
  fc.oneof(
    fc.string(),
    fc.nat({ max: 500 }).map(String),
    fc.constantFrom('all', 'MATURE', ' mature ', '-1', '1.5', '1e2', ''),
  ),
);
// Watcher defaults come from env config that Joi has already validated, so only primitives.
const primitiveArb = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.double(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
);
const defaultsArb = fc.record(
  {
    maturitymode: primitiveArb,
    maturityminagedays: primitiveArb,
    maturityskipreleases: primitiveArb,
    maturityreleasefallbackdays: primitiveArb,
  },
  { requiredKeys: [] },
);

describe('dd.updatePolicy.* label readers fuzz tests', () => {
  fcTest.prop([labelsArb, defaultsArb])(
    'resolveDockerDeclarativeUpdatePolicy never throws and only emits in-range, well-formed values',
    (labels, defaults) => {
      const warnings: string[] = [];
      const { env, label } = resolveDockerDeclarativeUpdatePolicy(labels, defaults, {
        logger: { warn: (message) => warnings.push(message) },
        containerName: 'fuzz',
      });
      for (const layer of [env, label]) {
        if (layer.maturityMode !== undefined) {
          expect(['all', 'mature']).toContain(layer.maturityMode);
        }
        if (layer.maturityMinAgeDays !== undefined) {
          expect(Number.isInteger(layer.maturityMinAgeDays)).toBe(true);
          expect(layer.maturityMinAgeDays).toBeGreaterThanOrEqual(MATURITY_MIN_AGE_DAYS_MIN);
          expect(layer.maturityMinAgeDays).toBeLessThanOrEqual(MATURITY_MIN_AGE_DAYS_MAX);
        }
        if (layer.maturitySkipReleases !== undefined) {
          expect(Number.isInteger(layer.maturitySkipReleases)).toBe(true);
          expect(layer.maturitySkipReleases).toBeGreaterThanOrEqual(0);
          expect(layer.maturitySkipReleases).toBeLessThanOrEqual(MATURITY_SKIP_RELEASES_MAX);
        }
        if (layer.maturityReleaseFallbackDays !== undefined) {
          expect(Number.isInteger(layer.maturityReleaseFallbackDays)).toBe(true);
          expect(layer.maturityReleaseFallbackDays).toBeGreaterThanOrEqual(0);
          expect(layer.maturityReleaseFallbackDays).toBeLessThanOrEqual(
            MATURITY_RELEASE_FALLBACK_DAYS_MAX,
          );
        }
      }
      for (const list of [label.skipTags, label.skipDigests]) {
        if (list !== undefined) {
          expect(list.length).toBeGreaterThan(0);
          expect(new Set(list).size).toBe(list.length);
          for (const entry of list) {
            expect(entry).toBe(entry.trim());
            expect(entry).not.toBe('');
          }
        }
      }
      // An unusable mode label is ignored, never applied, and is warned about once.
      const rawMode = labels[ddUpdatePolicyMaturityMode];
      if (
        label.maturityMode === undefined &&
        typeof rawMode === 'string' &&
        rawMode.trim() !== ''
      ) {
        expect(warnings).toHaveLength(1);
      } else {
        expect(warnings).toHaveLength(0);
      }
    },
  );
});
