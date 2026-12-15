import { setWarnLogger } from '../log/warn.js';
import * as configuration from './index.js';

const DEFAULT_MS = 1_800_000;

afterEach(() => {
  delete configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING;
  delete configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT;
});

describe('DD_UPDATE_CROSS_HOST_ORDERING', () => {
  test('is off when unset', () => {
    expect(configuration.getCrossHostOrderingEnabled()).toBe(false);
  });

  test.each([
    ['true', true],
    ['TRUE', true],
    [' true ', true],
    ['false', false],
    ['', false],
    ['yes', false],
    ['1', false],
  ])('reads %j as %s', (value, expected) => {
    configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_ORDERING = value;
    expect(configuration.getCrossHostOrderingEnabled()).toBe(expected);
  });
});

describe('DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT', () => {
  const warn = vi.fn();

  beforeEach(() => {
    warn.mockClear();
    setWarnLogger({ warn });
  });

  test('uses the supplied default when unset, without a warning', () => {
    expect(configuration.getCrossHostWaitTimeoutMs(DEFAULT_MS)).toBe(DEFAULT_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(['', '   '])('uses the default for blank value %j without a warning', (value) => {
    configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT = value;
    expect(configuration.getCrossHostWaitTimeoutMs(DEFAULT_MS)).toBe(DEFAULT_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    ['5000', 5000],
    [' 120000 ', 120000],
  ])('reads %j as %d', (value, expected) => {
    configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT = value;
    expect(configuration.getCrossHostWaitTimeoutMs(DEFAULT_MS)).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(['0', '-5', '1.5', 'abc', '10s'])(
    'falls back to the default with a warning for %j',
    (value) => {
      configuration.ddEnvVars.DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT = value;
      expect(configuration.getCrossHostWaitTimeoutMs(DEFAULT_MS)).toBe(DEFAULT_MS);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid DD_UPDATE_CROSS_HOST_WAIT_TIMEOUT "${value}"`),
      );
    },
  );
});
