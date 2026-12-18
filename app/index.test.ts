import { afterEach, describe, expect, test, vi } from 'vitest';

describe('bootstrap', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('loads the config file layer before importing main', async () => {
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const mainFactory = vi.fn(() => {
      calls.push('main');
      return {};
    });

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./main.js', mainFactory);

    await import('./index.js');

    expect(loadConfigFileIntoLayer).toHaveBeenCalledTimes(1);
    expect(mainFactory).toHaveBeenCalledTimes(1);
    expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'main']);
  });

  test('on a load failure, prints the loader message to stderr, sets exit code 1, and never imports main', async () => {
    const loadError = new Error('DD_CONFIG_FILE points at "/nope.yml", which does not exist');
    const loadConfigFileIntoLayer = vi.fn(async () => {
      throw loadError;
    });
    const mainFactory = vi.fn(() => ({}));
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const originalExitCode = process.exitCode;

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(stderrWrite).toHaveBeenCalledWith(`${loadError.message}\n`);
      expect(process.exitCode).toBe(1);
      expect(mainFactory).not.toHaveBeenCalled();
    } finally {
      process.exitCode = originalExitCode;
    }
  });

  test('a "config validate"/"config export" command is dispatched before the load, and never imports main', async () => {
    const loadConfigFileIntoLayer = vi.fn(async () => undefined);
    const mainFactory = vi.fn(() => ({}));
    const runConfigCommandIfRequested = vi.fn(async () => 0);
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.argv = ['node', 'index.js', 'config', 'validate'];
    process.exitCode = undefined;

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./configuration/config-cli.js', () => ({ runConfigCommandIfRequested }));
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(runConfigCommandIfRequested).toHaveBeenCalledWith(['config', 'validate']);
      expect(process.exitCode).toBe(0);
      expect(loadConfigFileIntoLayer).not.toHaveBeenCalled();
      expect(mainFactory).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });

  test('a non-config command never imports the config CLI and falls through to load-then-import-main', async () => {
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const mainFactory = vi.fn(() => {
      calls.push('main');
      return {};
    });
    const configCliFactory = vi.fn(() => {
      calls.push('config-cli');
      return { runConfigCommandIfRequested: vi.fn(async () => null) };
    });
    const originalArgv = process.argv;
    process.argv = ['node', 'index.js', '--agent'];

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./configuration/config-cli.js', configCliFactory);
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(configCliFactory).not.toHaveBeenCalled();
      expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'main']);
    } finally {
      process.argv = originalArgv;
    }
  });

  test('an unknown "config" subcommand falls through to the ordinary bootstrap', async () => {
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const mainFactory = vi.fn(() => {
      calls.push('main');
      return {};
    });
    const runConfigCommandIfRequested = vi.fn(async () => null);
    const originalArgv = process.argv;
    process.argv = ['node', 'index.js', 'config', 'unknown'];

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./configuration/config-cli.js', () => ({ runConfigCommandIfRequested }));
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(runConfigCommandIfRequested).toHaveBeenCalledWith(['config', 'unknown']);
      expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'main']);
    } finally {
      process.argv = originalArgv;
    }
  });

  test('the configuration singleton is not evaluated before the file layer is loaded', async () => {
    // Regression: a static import of config-cli.js reached configuration/index.ts
    // (via file/validate.ts) before loadConfigFileIntoLayer ran, so the merge saw
    // an empty file layer and every file-sourced value vanished at runtime.
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const configurationFactory = vi.fn(() => {
      calls.push('configuration');
      return {};
    });
    const originalArgv = process.argv;
    process.argv = ['node', 'index.js'];

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./configuration/index.js', configurationFactory);
    vi.doMock('./main.js', () => {
      calls.push('main');
      return {};
    });

    try {
      await import('./index.js');

      expect(configurationFactory).not.toHaveBeenCalled();
      expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'main']);
    } finally {
      process.argv = originalArgv;
    }
  });

  test('a "totp" command runs after the file layer is loaded, with the arguments after it, and never imports main', async () => {
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const runTotpCommand = vi.fn(() => {
      calls.push('totp');
      return 3;
    });
    const mainFactory = vi.fn(() => ({}));
    const umask = vi.spyOn(process, 'umask').mockImplementation(() => {
      calls.push('umask');
      return 0o022;
    });
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.argv = ['node', 'index.js', 'totp', 'remove', '--username', 'eve'];
    process.exitCode = undefined;

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./api/totp-offline-cli.js', () => ({ runTotpCommand }));
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(runTotpCommand).toHaveBeenCalledWith(['remove', '--username', 'eve']);
      // Owner-only before the store is opened: SQLite creates its sidecar files under the umask.
      expect(umask).toHaveBeenCalledWith(0o077);
      expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'umask', 'totp']);
      expect(process.exitCode).toBe(3);
      expect(mainFactory).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });

  test('a "totp" command whose configuration cannot be loaded says why and exits 1', async () => {
    const loadConfigFileIntoLayer = vi.fn(async () => undefined);
    const mainFactory = vi.fn(() => ({}));
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'umask').mockReturnValue(0o022);
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.argv = ['node', 'index.js', 'totp', 'status'];
    process.exitCode = undefined;

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./api/totp-offline-cli.js', () => {
      throw new Error("ENOENT: no such file or directory, open '/run/secrets/gone'");
    });
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');

      expect(stderrWrite).toHaveBeenCalledWith(
        expect.stringContaining('The totp command could not load the configuration: '),
      );
      expect(process.exitCode).toBe(1);
      expect(mainFactory).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });

  test('a "scan" command runs after the file layer loads, in observation mode, and never imports main', async () => {
    const calls: string[] = [];
    const loadConfigFileIntoLayer = vi.fn(async () => {
      calls.push('loadConfigFileIntoLayer');
    });
    const mainFactory = vi.fn(() => ({}));
    const runScanCommand = vi.fn(async () => {
      calls.push('scan');
      return 3;
    });
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.argv = ['node', 'index.js', 'scan', '--updates-only'];

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
    vi.doMock('./cli/scan.js', () => ({ runScanCommand, SCAN_EXIT_TIMEOUT: 4 }));
    vi.doMock('./main.js', mainFactory);

    try {
      await import('./index.js');
      const { isObservationMode } = await import('./runtime/observation-mode.js');

      expect(runScanCommand).toHaveBeenCalledWith(['--updates-only']);
      expect(calls).toStrictEqual(['loadConfigFileIntoLayer', 'scan']);
      expect(process.exitCode).toBe(3);
      expect(isObservationMode()).toBe(true);
      expect(mainFactory).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });

  test('a timed-out scan exits explicitly once stdout has drained', async () => {
    const runScanCommand = vi.fn(async () => 4);
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    process.argv = ['node', 'index.js', 'scan'];
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(((
      _chunk: unknown,
      callback?: () => void,
    ) => {
      callback?.();
      return true;
    }) as never);

    vi.resetModules();
    vi.doMock('./configuration/file/loader.js', () => ({
      loadConfigFileIntoLayer: vi.fn(async () => undefined),
    }));
    vi.doMock('./cli/scan.js', () => ({ runScanCommand, SCAN_EXIT_TIMEOUT: 4 }));
    vi.doMock('./main.js', () => ({}));

    try {
      await import('./index.js');

      expect(exit).toHaveBeenCalledWith(4);
    } finally {
      process.argv = originalArgv;
      process.exitCode = originalExitCode;
    }
  });
});

test('converts Kubernetes stdin without loading server configuration', async () => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const runKubernetesImages = vi.fn(async () => 2);
  const loadConfigFileIntoLayer = vi.fn();
  vi.resetModules();
  vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
  vi.doMock('./cli/kubernetes-images.js', () => ({ runKubernetesImages }));
  try {
    process.argv = ['node', 'index.js', 'kubernetes-images', '--bad'];
    await import('./index.js');
    expect(runKubernetesImages).toHaveBeenCalledWith(process.stdin, ['--bad']);
    expect(process.exitCode).toBe(2);
    expect(loadConfigFileIntoLayer).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.doUnmock('./cli/kubernetes-images.js');
  }
});

test.each([true, false])('checks --require-fips before configuration (ready=%s)', async (ready) => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const loadConfigFileIntoLayer = vi.fn();
  const main = vi.fn(() => ({}));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.resetModules();
  vi.doMock('./runtime/fips.js', () => ({ checkFipsRuntime: () => ready }));
  vi.doMock('./configuration/file/loader.js', () => ({ loadConfigFileIntoLayer }));
  vi.doMock('./main.js', main);
  try {
    process.argv = ['node', 'index.js', '--require-fips', '--agent'];
    await import('./index.js');
    expect(loadConfigFileIntoLayer).toHaveBeenCalledTimes(Number(ready));
    expect(main).toHaveBeenCalledTimes(Number(ready));
    if (ready) expect(process.argv.slice(2)).toEqual(['--agent']);
    else {
      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('FIPS'));
    }
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.doUnmock('./runtime/fips.js');
    stderr.mockRestore();
  }
});
