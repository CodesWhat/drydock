const configureGlobal = vi.hoisted(() => vi.fn());

vi.mock('fast-check', () => ({ configureGlobal }));

const ENV_KEYS = ['FUZZ_NUM_RUNS', 'FUZZ_SEED'] as const;

describe('fuzz setup file', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.resetModules();
    configureGlobal.mockClear();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    vi.restoreAllMocks();
  });

  test('does not touch fast-check for a file that is not a fuzz test', async () => {
    await import('./fuzz-setup.js');

    expect(configureGlobal).not.toHaveBeenCalled();
  });

  test('sets the seed and leaves numRuns alone for a fuzz file with no FUZZ_NUM_RUNS', async () => {
    vi.spyOn(expect, 'getState').mockReturnValue({
      testPath: '/app/tag/index.fuzz.test.ts',
    } as never);
    process.env.FUZZ_SEED = '42';

    await import('./fuzz-setup.js');

    expect(configureGlobal).toHaveBeenCalledWith({ seed: 42 });
  });

  test('sets the seed and numRuns for a fuzz file under a deep profile', async () => {
    vi.spyOn(expect, 'getState').mockReturnValue({
      testPath: '/app/tag/index.fuzz.test.ts',
    } as never);
    process.env.FUZZ_SEED = '42';
    process.env.FUZZ_NUM_RUNS = '2000';

    await import('./fuzz-setup.js');

    expect(configureGlobal).toHaveBeenCalledWith({ seed: 42, numRuns: 2000 });
  });

  test('scales the vitest test timeout with the fuzz run count', async () => {
    const setConfig = vi.spyOn(vi, 'setConfig').mockImplementation(() => undefined);
    vi.spyOn(expect, 'getState').mockReturnValue({
      testPath: '/app/tag/index.fuzz.test.ts',
    } as never);
    process.env.FUZZ_SEED = '42';
    process.env.FUZZ_NUM_RUNS = '10000';

    await import('./fuzz-setup.js');

    expect(setConfig).toHaveBeenCalledWith({ testTimeout: 500_000 });
  });
});
