import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type WarnModule = typeof import('./warn.js');

let warnModule: WarnModule;

beforeEach(async () => {
  vi.resetModules();
  warnModule = await import('./warn.js');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('setWarnLogger', () => {
  test('a logger without an error method leaves errors on the console', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.fn();

    warnModule.setWarnLogger({ warn });
    warnModule.logError('failed');
    warnModule.logWarn('careful');

    expect(consoleError).toHaveBeenCalledWith('failed');
    expect(warn).toHaveBeenCalledWith('careful');
  });

  test('a logger with an error method receives errors instead of the console', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = vi.fn();

    warnModule.setWarnLogger({ warn: vi.fn(), error });
    warnModule.logError('failed');

    expect(error).toHaveBeenCalledWith('failed');
    expect(consoleError).not.toHaveBeenCalled();
  });

  test('an error method removed after registration is skipped rather than thrown', () => {
    const logger: { warn: (m: string) => void; error?: (m: string) => void } = {
      warn: vi.fn(),
      error: vi.fn(),
    };
    warnModule.setWarnLogger(logger);
    logger.error = undefined;

    expect(() => warnModule.logError('failed')).not.toThrow();
  });
});
