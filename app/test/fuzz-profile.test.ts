import { formatFuzzProfile, resolveFuzzProfile } from './fuzz-profile.js';

describe('resolveFuzzProfile', () => {
  test('leaves numRuns to fast-check and draws a seed when nothing is set', () => {
    const profile = resolveFuzzProfile({}, () => 99);

    expect(profile).toEqual({ numRuns: undefined, seed: 99, warnings: [] });
  });

  test('draws a seed in the 32-bit signed range by default', () => {
    const { seed } = resolveFuzzProfile({});

    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBeGreaterThanOrEqual(0);
    expect(seed).toBeLessThan(2 ** 31);
  });

  test('reads a positive integer FUZZ_NUM_RUNS and an integer FUZZ_SEED', () => {
    const profile = resolveFuzzProfile({ FUZZ_NUM_RUNS: '2000', FUZZ_SEED: '-17' }, () => 1);

    expect(profile).toEqual({ numRuns: 2000, seed: -17, warnings: [] });
  });

  test('treats empty strings as unset without a warning', () => {
    const profile = resolveFuzzProfile({ FUZZ_NUM_RUNS: '', FUZZ_SEED: '' }, () => 5);

    expect(profile).toEqual({ numRuns: undefined, seed: 5, warnings: [] });
  });

  test.each(['0', '-3', '1.5', 'abc', '10x', '99999999999999999999'])(
    'falls back with a warning for FUZZ_NUM_RUNS=%s',
    (value) => {
      const profile = resolveFuzzProfile({ FUZZ_NUM_RUNS: value }, () => 5);

      expect(profile.numRuns).toBeUndefined();
      expect(profile.seed).toBe(5);
      expect(profile.warnings).toEqual([
        `FUZZ_NUM_RUNS=${JSON.stringify(value)} is not a positive integer, using the fast-check default`,
      ]);
    },
  );

  test.each(['1.5', 'abc', '0x10', '99999999999999999999'])(
    'falls back to a random seed with a warning for FUZZ_SEED=%s',
    (value) => {
      const profile = resolveFuzzProfile({ FUZZ_SEED: value }, () => 5);

      expect(profile.seed).toBe(5);
      expect(profile.warnings).toEqual([
        `FUZZ_SEED=${JSON.stringify(value)} is not an integer, using a random seed`,
      ]);
    },
  );

  test('reports both bad values at once', () => {
    const profile = resolveFuzzProfile({ FUZZ_NUM_RUNS: 'x', FUZZ_SEED: 'y' }, () => 5);

    expect(profile.warnings).toHaveLength(2);
  });
});

describe('formatFuzzProfile', () => {
  test('prints the line the CI summary greps for', () => {
    expect(formatFuzzProfile({ numRuns: 2000, seed: 42, warnings: [] })).toBe(
      'fuzz profile: numRuns=2000 seed=42',
    );
  });

  test('says default when numRuns is left to fast-check', () => {
    expect(formatFuzzProfile({ numRuns: undefined, seed: -1, warnings: [] })).toBe(
      'fuzz profile: numRuns=default seed=-1',
    );
  });
});
