import { randomInt } from 'node:crypto';

export interface FuzzProfile {
  /** Undefined means "leave fast-check's own default in place". */
  numRuns: number | undefined;
  seed: number;
  warnings: string[];
}

export interface FuzzEnv {
  FUZZ_NUM_RUNS?: string;
  FUZZ_SEED?: string;
}

const POSITIVE_INTEGER = /^\d+$/;
const INTEGER = /^-?\d+$/;

function generateSeed(): number {
  return randomInt(0, 2 ** 31);
}

/**
 * Reads FUZZ_NUM_RUNS and FUZZ_SEED. A bad value falls back with a warning
 * instead of throwing, so a typo in a workflow can't take the whole suite down.
 */
export function resolveFuzzProfile(
  env: FuzzEnv,
  makeSeed: () => number = generateSeed,
): FuzzProfile {
  const warnings: string[] = [];

  let numRuns: number | undefined;
  if (env.FUZZ_NUM_RUNS) {
    const parsed = POSITIVE_INTEGER.test(env.FUZZ_NUM_RUNS) ? Number(env.FUZZ_NUM_RUNS) : 0;
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      numRuns = parsed;
    } else {
      warnings.push(
        `FUZZ_NUM_RUNS=${JSON.stringify(env.FUZZ_NUM_RUNS)} is not a positive integer, using the fast-check default`,
      );
    }
  }

  let seed: number | undefined;
  if (env.FUZZ_SEED) {
    const parsed = INTEGER.test(env.FUZZ_SEED) ? Number(env.FUZZ_SEED) : Number.NaN;
    if (Number.isSafeInteger(parsed)) {
      seed = parsed;
    } else {
      warnings.push(
        `FUZZ_SEED=${JSON.stringify(env.FUZZ_SEED)} is not an integer, using a random seed`,
      );
    }
  }

  return { numRuns, seed: seed ?? makeSeed(), warnings };
}

const DEFAULT_TEST_TIMEOUT_MS = 5_000;
const FAST_CHECK_DEFAULT_NUM_RUNS = 100;
const MAX_TEST_TIMEOUT_MS = 10 * 60 * 1_000;

/**
 * Vitest's per-test timeout for a fuzz file. A property runs numRuns cases
 * inside one test, so the 5s default that fits fast-check's 100 runs times out
 * under the deep profile. Scales linearly with the run count, capped at 10
 * minutes.
 */
export function fuzzTestTimeoutMs(numRuns: number | undefined): number {
  if (numRuns === undefined || numRuns <= FAST_CHECK_DEFAULT_NUM_RUNS) {
    return DEFAULT_TEST_TIMEOUT_MS;
  }
  return Math.min(
    MAX_TEST_TIMEOUT_MS,
    Math.ceil((DEFAULT_TEST_TIMEOUT_MS * numRuns) / FAST_CHECK_DEFAULT_NUM_RUNS),
  );
}

export function formatFuzzProfile(profile: FuzzProfile): string {
  return `fuzz profile: numRuns=${profile.numRuns ?? 'default'} seed=${profile.seed}`;
}
