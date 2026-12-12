import fs from 'node:fs';
import * as configuration from './index.js';

// Pins behavior in configuration/index.ts that Stryker flagged as unverified: the oversized secret
// file error type and the base path rejection message.

let envSnapshot: Record<string, string | undefined>;

beforeEach(() => {
  envSnapshot = { ...configuration.ddEnvVars };
});

afterEach(() => {
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  Object.assign(configuration.ddEnvVars, envSnapshot);
  vi.restoreAllMocks();
});

describe('replaceSecrets oversized secret error', () => {
  test('rejects with an Error naming the env var and the byte limit', async () => {
    const handle = {
      stat: vi
        .fn()
        .mockResolvedValue({ size: 1024 * 1024 + 1, mode: 0o100600, isFile: () => true }),
      read: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );

    const error = await configuration.replaceSecrets({ DD_HUGE__FILE: '/run/secrets/huge' }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Secret file for DD_HUGE__FILE exceeds maximum size of 1048576 bytes',
    );
  });
});

describe('DD_SERVER_BASEPATH rejection', () => {
  test('an unsafe base path fails with the joi invalid value message', () => {
    delete configuration.ddEnvVars.DD_SERVER_BASEPATH;
    configuration.ddEnvVars.DD_SERVER_BASEPATH = '/a b';

    expect(() => configuration.getServerConfiguration()).toThrow(
      '"basepath" contains an invalid value',
    );
  });
});
