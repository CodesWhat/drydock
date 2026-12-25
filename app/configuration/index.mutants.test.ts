import { ddEnvVars, getSecurityConfiguration } from './index.js';

// Pins the digits-only rule for the worker pids limit that Stryker flagged as unverified.

describe('worker pids limit spelling', () => {
  afterEach(() => {
    delete ddEnvVars.DD_SECURITY_WORKER_PIDS_LIMIT;
  });

  // Each of these converts to a number inside the range, so only the spelling can refuse it.
  test.each(['+64', '0x40', '64.0', '6e1'])('refuses %j', (value) => {
    ddEnvVars.DD_SECURITY_WORKER_PIDS_LIMIT = value;

    expect(() => getSecurityConfiguration()).toThrow(
      `Invalid DD_SECURITY_WORKER_PIDS_LIMIT value: ${value}.`,
    );
  });
});
