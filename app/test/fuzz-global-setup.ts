import { formatFuzzProfile, resolveFuzzProfile } from './fuzz-profile.js';

interface FuzzRunContext {
  vitest?: { filenamePattern?: string[] };
}

/**
 * Runs once per vitest run, before any worker starts. It fixes one seed for the
 * whole run and hands it to the workers through the environment, so every fuzz
 * file shares it and a failure reproduces with FUZZ_SEED alone. The profile
 * line is printed only when the run is aimed at fuzz files or the profile was
 * set explicitly, so a plain `npm test` stays quiet.
 */
export default function setup(project?: FuzzRunContext): void {
  const explicit = Boolean(process.env.FUZZ_SEED || process.env.FUZZ_NUM_RUNS);
  const profile = resolveFuzzProfile(process.env);

  process.env.FUZZ_SEED = String(profile.seed);
  if (profile.numRuns === undefined) {
    delete process.env.FUZZ_NUM_RUNS;
  } else {
    process.env.FUZZ_NUM_RUNS = String(profile.numRuns);
  }

  for (const warning of profile.warnings) {
    console.warn(`fuzz profile warning: ${warning}`);
  }

  const filters = project?.vitest?.filenamePattern ?? [];
  if (explicit || filters.some((filter) => filter.includes('fuzz'))) {
    console.log(formatFuzzProfile(profile));
  }
}
