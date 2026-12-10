import setup from './fuzz-global-setup.js';

const ENV_KEYS = ['FUZZ_NUM_RUNS', 'FUZZ_SEED'] as const;

describe('fuzz global setup', () => {
  const saved: Record<string, string | undefined> = {};
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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

  test('exports one seed for the workers and stays quiet on a non-fuzz run', () => {
    setup({ vitest: { filenamePattern: ['tag/index.test.ts'] } });

    expect(process.env.FUZZ_SEED).toMatch(/^\d+$/);
    expect(process.env.FUZZ_NUM_RUNS).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  test('stays quiet when vitest passes no project context', () => {
    setup();

    expect(process.env.FUZZ_SEED).toMatch(/^\d+$/);
    expect(log).not.toHaveBeenCalled();
  });

  test('logs the profile when the run is filtered to fuzz files', () => {
    setup({ vitest: { filenamePattern: ['.fuzz.test.ts'] } });

    expect(log).toHaveBeenCalledWith(`fuzz profile: numRuns=default seed=${process.env.FUZZ_SEED}`);
  });

  test('logs and keeps an explicit profile, even with no filter', () => {
    process.env.FUZZ_NUM_RUNS = '2000';
    process.env.FUZZ_SEED = '42';

    setup({ vitest: {} });

    expect(process.env.FUZZ_SEED).toBe('42');
    expect(process.env.FUZZ_NUM_RUNS).toBe('2000');
    expect(log).toHaveBeenCalledWith('fuzz profile: numRuns=2000 seed=42');
  });

  test('warns on bad values and replaces them so workers do not warn again', () => {
    process.env.FUZZ_NUM_RUNS = 'lots';
    process.env.FUZZ_SEED = 'nope';

    setup({ vitest: { filenamePattern: ['fuzz'] } });

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('FUZZ_NUM_RUNS="lots"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('FUZZ_SEED="nope"'));
    expect(process.env.FUZZ_NUM_RUNS).toBeUndefined();
    expect(process.env.FUZZ_SEED).toMatch(/^\d+$/);
  });
});
