import { fuzzTestTimeoutMs, resolveFuzzProfile } from './fuzz-profile.js';

// fast-check only matters to the *.fuzz.test.ts files, so the import stays out
// of every other test file's startup.
if (expect.getState().testPath?.includes('.fuzz.test.')) {
  const { configureGlobal } = await import('fast-check');
  const { numRuns, seed } = resolveFuzzProfile(process.env);
  configureGlobal(numRuns === undefined ? { seed } : { seed, numRuns });
  vi.setConfig({ testTimeout: fuzzTestTimeoutMs(numRuns) });
}
