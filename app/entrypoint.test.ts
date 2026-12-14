import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkDockerSockets,
  checkRootGuard,
  checkShellDependencies,
  checkStoreDirectory,
  collectDockerSockets,
  DEFAULT_DOCKER_SOCKET_PATH,
  ENTRYPOINT_UMASK,
  type EntrypointDeps,
  findShellFeatures,
  isEntrypoint,
  main,
  runPreflight,
} from './entrypoint.js';

// The default importApp loads the real app (it bootstraps the whole runtime);
// keep that out of the test process.
vi.mock('./index.js', () => ({}));

const ENTRYPOINT_SOURCE = fileURLToPath(new URL('./entrypoint.ts', import.meta.url));

interface FakeFsOptions {
  /** Map of path to the gid of an existing entry. */
  entries?: Record<string, number>;
  /** Existing directories (they stat as directories, not sockets). */
  directories?: string[];
  /** Paths the current process can't read or write. */
  denied?: string[];
  /** Paths that exist for `existsSync` (defaults to `/bin/sh`). */
  present?: string[];
}

function createFakeFs({
  entries = {},
  directories = [],
  denied = [],
  present = ['/bin/sh'],
}: FakeFsOptions = {}) {
  return {
    statSync: vi.fn((target: string) => {
      if (directories.includes(target)) {
        return { gid: 0, uid: 0, isDirectory: () => true };
      }
      return Object.hasOwn(entries, target)
        ? { gid: entries[target], uid: 0, isDirectory: () => false }
        : undefined;
    }),
    accessSync: vi.fn((target: string) => {
      if (denied.includes(target)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
    }),
    existsSync: vi.fn((target: string) => present.includes(target)),
  };
}

function createDeps(overrides: Partial<EntrypointDeps> = {}): EntrypointDeps {
  return {
    env: {},
    fs: createFakeFs(),
    getuid: () => 1000,
    getgid: () => 1000,
    umask: vi.fn(),
    stderr: vi.fn(),
    setExitCode: vi.fn(),
    importApp: vi.fn(async () => ({})),
    ...overrides,
  };
}

describe('checkRootGuard', () => {
  test('allows a non-root user without looking at the env', () => {
    expect(checkRootGuard(1000, {})).toEqual({});
  });

  test('refuses root with neither flag', () => {
    const result = checkRootGuard(0, {});
    expect(result.failure).toContain('Refusing implicit root mode');
    expect(result.failure).toContain('DD_RUN_AS_ROOT=true');
    expect(result.failure).toContain('DD_ALLOW_INSECURE_ROOT=true');
    expect(result.warning).toBeUndefined();
  });

  test('refuses root with only DD_ALLOW_INSECURE_ROOT', () => {
    const result = checkRootGuard(0, { DD_ALLOW_INSECURE_ROOT: 'true' });
    expect(result.failure).toContain('Refusing implicit root mode');
  });

  test('refuses root with only DD_RUN_AS_ROOT, using the shell script acknowledgment message', () => {
    const result = checkRootGuard(0, { DD_RUN_AS_ROOT: 'true' });
    expect(result.failure).toContain(
      'Refusing to run Drydock in root mode without explicit break-glass acknowledgment.',
    );
    expect(result.failure).toContain('Recommended fix (secure)');
  });

  test('requires the exact value true for both flags', () => {
    expect(
      checkRootGuard(0, { DD_RUN_AS_ROOT: 'TRUE', DD_ALLOW_INSECURE_ROOT: 'true' }).failure,
    ).toBeDefined();
    expect(
      checkRootGuard(0, { DD_RUN_AS_ROOT: 'true', DD_ALLOW_INSECURE_ROOT: '1' }).failure,
    ).toBeDefined();
  });

  test('allows root with both flags and warns', () => {
    const result = checkRootGuard(0, { DD_RUN_AS_ROOT: 'true', DD_ALLOW_INSECURE_ROOT: 'true' });
    expect(result.failure).toBeUndefined();
    expect(result.warning).toBe(
      'WARNING: insecure root mode enabled (DD_RUN_AS_ROOT + DD_ALLOW_INSECURE_ROOT)',
    );
  });
});

describe('collectDockerSockets', () => {
  test('uses the default socket when no watcher is configured', () => {
    expect(collectDockerSockets({})).toEqual([DEFAULT_DOCKER_SOCKET_PATH]);
  });

  test('lets DD_ENTRYPOINT_DOCKER_SOCK override the default path', () => {
    expect(collectDockerSockets({ DD_ENTRYPOINT_DOCKER_SOCK: '/run/other.sock' })).toEqual([
      '/run/other.sock',
    ]);
  });

  test('uses the socket of a configured watcher', () => {
    expect(collectDockerSockets({ DD_WATCHER_LOCAL_SOCKET: '/run/custom.sock' })).toEqual([
      '/run/custom.sock',
    ]);
  });

  test('skips a watcher that has a TCP host', () => {
    expect(collectDockerSockets({ DD_WATCHER_REMOTE_HOST: 'proxy.internal' })).toEqual([]);
  });

  test('prefers the host over a socket on the same watcher', () => {
    expect(
      collectDockerSockets({
        DD_WATCHER_LOCAL_HOST: 'proxy.internal',
        DD_WATCHER_LOCAL_SOCKET: '/run/custom.sock',
      }),
    ).toEqual([]);
  });

  test('falls back to the default socket for a watcher with an empty host', () => {
    expect(collectDockerSockets({ DD_WATCHER_LOCAL_HOST: '' })).toEqual([
      DEFAULT_DOCKER_SOCKET_PATH,
    ]);
  });

  test('checks each distinct socket once across watchers', () => {
    expect(
      collectDockerSockets({
        DD_WATCHER_A_SOCKET: '/run/a.sock',
        DD_WATCHER_B_SOCKET: '/run/a.sock',
        DD_WATCHER_C_SOCKET: '/run/c.sock',
        DD_WATCHER_D_HOST: 'proxy.internal',
      }),
    ).toEqual(['/run/a.sock', '/run/c.sock']);
  });

  test('matches multi-word watcher names and ignores other DD_WATCHER keys', () => {
    expect(
      collectDockerSockets({
        DD_WATCHER_MY_NODE_SOCKET: '/run/node.sock',
        DD_WATCHER_MY_NODE_CRON: '0 * * * *',
        DD_OTHER_SOCKET: '/nope',
      }),
    ).toEqual(['/run/node.sock']);
  });
});

describe('checkDockerSockets', () => {
  test('passes when the socket is readable and writable', () => {
    const fakeFs = createFakeFs({ entries: { '/var/run/docker.sock': 998 } });
    expect(
      checkDockerSockets(['/var/run/docker.sock'], {
        fs: fakeFs,
        getuid: () => 1000,
        getgid: () => 1000,
      }),
    ).toBeUndefined();
    expect(fakeFs.accessSync).toHaveBeenCalledWith('/var/run/docker.sock', 6);
  });

  test('skips a socket that does not exist', () => {
    const fakeFs = createFakeFs();
    expect(
      checkDockerSockets(['/var/run/docker.sock'], {
        fs: fakeFs,
        getuid: () => 1000,
        getgid: () => 1000,
      }),
    ).toBeUndefined();
    expect(fakeFs.accessSync).not.toHaveBeenCalled();
  });

  test('passes with nothing to check', () => {
    expect(
      checkDockerSockets([], { fs: createFakeFs(), getuid: () => 1000, getgid: () => 1000 }),
    ).toBeUndefined();
  });

  test('names the socket gid in group_add when the socket is not accessible', () => {
    const fakeFs = createFakeFs({
      entries: { '/var/run/docker.sock': 998 },
      denied: ['/var/run/docker.sock'],
    });
    const message = checkDockerSockets(['/var/run/docker.sock'], {
      fs: fakeFs,
      getuid: () => 1000,
      getgid: () => 1001,
    });
    expect(message).toContain('/var/run/docker.sock');
    expect(message).toContain('uid 1000 (gid 1001)');
    expect(message).toContain('group_add: ["998"]');
    expect(message).toContain('sockguard');
  });

  test('reports the first inaccessible socket after passing earlier ones', () => {
    const fakeFs = createFakeFs({
      entries: { '/run/a.sock': 10, '/run/b.sock': 20 },
      denied: ['/run/b.sock'],
    });
    const message = checkDockerSockets(['/run/a.sock', '/run/b.sock'], {
      fs: fakeFs,
      getuid: () => 1000,
      getgid: () => 1000,
    });
    expect(message).toContain('/run/b.sock');
    expect(message).toContain('group_add: ["20"]');
  });
});

describe('checkStoreDirectory', () => {
  const ids = { getuid: () => 1000, getgid: () => 1001 };

  test('passes when the default store folder is writable', () => {
    const fakeFs = createFakeFs({ directories: ['/store'] });
    expect(checkStoreDirectory({}, { fs: fakeFs, ...ids })).toBeUndefined();
    expect(fakeFs.accessSync).toHaveBeenCalledWith('/store', 2);
  });

  test('passes when the store folder is missing, the app creates it', () => {
    const fakeFs = createFakeFs();
    expect(checkStoreDirectory({}, { fs: fakeFs, ...ids })).toBeUndefined();
    expect(fakeFs.accessSync).not.toHaveBeenCalled();
  });

  test('passes when the store path exists but is not a directory', () => {
    const fakeFs = createFakeFs({ entries: { '/store': 0 }, denied: ['/store'] });
    expect(checkStoreDirectory({}, { fs: fakeFs, ...ids })).toBeUndefined();
    expect(fakeFs.accessSync).not.toHaveBeenCalled();
  });

  test('fails with the shell message when the folder is not writable', () => {
    const fakeFs = createFakeFs({ directories: ['/store'], denied: ['/store'] });
    expect(checkStoreDirectory({}, { fs: fakeFs, ...ids })).toBe(
      `Drydock can't write to the store folder /store as uid 1000 (gid 1001).

Fix: make the host folder mounted at /store writable by that user, e.g.
  chown -R 1000:1001 <host path>`,
    );
  });

  test('honours DD_STORE_PATH', () => {
    const fakeFs = createFakeFs({ directories: ['/data/dd'], denied: ['/data/dd'] });
    expect(checkStoreDirectory({ DD_STORE_PATH: '/data/dd' }, { fs: fakeFs, ...ids })).toContain(
      'store folder /data/dd as uid 1000',
    );
  });

  test('treats an empty DD_STORE_PATH as unset, like ${DD_STORE_PATH:-/store}', () => {
    const fakeFs = createFakeFs({ directories: ['/store'], denied: ['/store'] });
    expect(checkStoreDirectory({ DD_STORE_PATH: '' }, { fs: fakeFs, ...ids })).toContain(
      'store folder /store as uid',
    );
  });
});

describe('findShellFeatures', () => {
  test('is empty for a plain configuration', () => {
    expect(findShellFeatures({ DD_WATCHER_LOCAL_SOCKET: '/x' })).toEqual([]);
  });

  test('detects DD_HOOKS_ENABLED the way the hook runner reads it', () => {
    expect(findShellFeatures({ DD_HOOKS_ENABLED: ' True ' })).toEqual([
      'lifecycle hooks (DD_HOOKS_ENABLED=true)',
    ]);
    expect(findShellFeatures({ DD_HOOKS_ENABLED: 'false' })).toEqual([]);
  });

  test('detects a configured command action', () => {
    expect(findShellFeatures({ DD_ACTION_COMMAND_NOTIFY_CMD: 'echo hi' })).toEqual([
      'the command action (DD_ACTION_COMMAND_NOTIFY_CMD)',
    ]);
  });

  test('detects both', () => {
    expect(
      findShellFeatures({ DD_HOOKS_ENABLED: 'true', DD_ACTION_COMMAND_A_CMD: 'x' }),
    ).toHaveLength(2);
  });
});

describe('checkShellDependencies', () => {
  test('passes when nothing needs a shell, whether or not /bin/sh exists', () => {
    expect(checkShellDependencies({}, { fs: createFakeFs({ present: [] }) })).toBeUndefined();
  });

  test('passes when hooks are enabled and /bin/sh exists', () => {
    expect(
      checkShellDependencies({ DD_HOOKS_ENABLED: 'true' }, { fs: createFakeFs() }),
    ).toBeUndefined();
  });

  test('fails fast for hooks without /bin/sh and points at the default image', () => {
    const message = checkShellDependencies(
      { DD_HOOKS_ENABLED: 'true' },
      { fs: createFakeFs({ present: [] }) },
    );
    expect(message).toContain('no /bin/sh');
    expect(message).toContain('lifecycle hooks (DD_HOOKS_ENABLED=true) needs a shell');
    expect(message).toContain('default (non-hardened) Drydock image');
  });

  test('fails fast for the command action without /bin/sh', () => {
    const message = checkShellDependencies(
      { DD_ACTION_COMMAND_RUN_CMD: 'echo hi' },
      { fs: createFakeFs({ present: [] }) },
    );
    expect(message).toContain('the command action (DD_ACTION_COMMAND_RUN_CMD) needs a shell');
  });

  test('lists both features with plural agreement', () => {
    const message = checkShellDependencies(
      { DD_HOOKS_ENABLED: 'true', DD_ACTION_COMMAND_RUN_CMD: 'echo hi' },
      { fs: createFakeFs({ present: [] }) },
    );
    expect(message).toContain(' and the command action');
    expect(message).toContain(' need a shell');
  });
});

describe('runPreflight', () => {
  test('passes a non-root user with no socket and no shell features', () => {
    const deps = createDeps();
    expect(runPreflight(deps)).toBeUndefined();
    expect(deps.stderr).not.toHaveBeenCalled();
  });

  test('returns the root refusal before any other check', () => {
    const fakeFs = createFakeFs();
    const deps = createDeps({ getuid: () => 0, fs: fakeFs });
    expect(runPreflight(deps)).toContain('Refusing implicit root mode');
    expect(fakeFs.statSync).not.toHaveBeenCalled();
  });

  test('warns and continues for acknowledged root', () => {
    const deps = createDeps({
      getuid: () => 0,
      env: { DD_RUN_AS_ROOT: 'true', DD_ALLOW_INSECURE_ROOT: 'true' },
    });
    expect(runPreflight(deps)).toBeUndefined();
    expect(deps.stderr).toHaveBeenCalledWith(expect.stringContaining('insecure root mode enabled'));
  });

  test('returns the socket failure', () => {
    const deps = createDeps({
      fs: createFakeFs({
        entries: { '/var/run/docker.sock': 998 },
        denied: ['/var/run/docker.sock'],
      }),
    });
    expect(runPreflight(deps)).toContain('group_add: ["998"]');
  });

  test('skips the socket check for a TCP host and reaches the shell check', () => {
    const fakeFs = createFakeFs({ present: [] });
    const deps = createDeps({
      env: { DD_WATCHER_REMOTE_HOST: 'proxy.internal', DD_HOOKS_ENABLED: 'true' },
      fs: fakeFs,
    });
    expect(runPreflight(deps)).toContain('no /bin/sh');
    expect(fakeFs.statSync).not.toHaveBeenCalledWith('/var/run/docker.sock', expect.anything());
  });

  test('returns the store failure before the socket check', () => {
    const deps = createDeps({
      fs: createFakeFs({
        directories: ['/store'],
        entries: { '/var/run/docker.sock': 998 },
        denied: ['/store', '/var/run/docker.sock'],
      }),
    });
    expect(runPreflight(deps)).toContain("can't write to the store folder /store");
  });
});

describe('main', () => {
  test('sets the umask, then imports the app on the happy path', async () => {
    const order: string[] = [];
    const deps = createDeps({
      umask: vi.fn(() => order.push('umask')),
      importApp: vi.fn(async () => order.push('import')),
    });
    await main(deps);
    expect(deps.umask).toHaveBeenCalledWith(ENTRYPOINT_UMASK);
    expect(ENTRYPOINT_UMASK).toBe(0o077);
    expect(order).toEqual(['umask', 'import']);
    expect(deps.setExitCode).not.toHaveBeenCalled();
    expect(deps.stderr).not.toHaveBeenCalled();
  });

  test('prints the refusal, sets exit code 1 and never imports the app', async () => {
    const deps = createDeps({ getuid: () => 0 });
    await main(deps);
    expect(deps.umask).toHaveBeenCalledWith(ENTRYPOINT_UMASK);
    expect(deps.stderr).toHaveBeenCalledWith(expect.stringContaining('Refusing implicit root'));
    expect(deps.setExitCode).toHaveBeenCalledWith(1);
    expect(deps.importApp).not.toHaveBeenCalled();
  });

  test('uses the real process by default', async () => {
    vi.stubEnv('DD_WATCHER_ENTRYPOINTTEST_HOST', 'proxy.internal');
    const umask = vi.spyOn(process, 'umask').mockImplementation(() => 0);
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.spyOn(process, 'getgid').mockReturnValue(1000);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await main();
      expect(umask).toHaveBeenCalledWith(0o077);
      expect(write).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  test('the default stderr and exit code writers target the real process', async () => {
    const previousExitCode = process.exitCode;
    vi.spyOn(process, 'umask').mockImplementation(() => 0);
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.stubEnv('DD_RUN_AS_ROOT', '');
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await main();
      expect(write).toHaveBeenCalledWith(
        expect.stringMatching(/Refusing implicit root mode.*\n$/s),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});

describe('main with the real fs and ids', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  test('reports the socket gid and the process ids it read', async () => {
    vi.stubEnv('DD_WATCHER_ENTRYPOINTTEST_SOCKET', '/run/entrypoint-test.sock');
    vi.spyOn(process, 'umask').mockImplementation(() => 0);
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.spyOn(process, 'getgid').mockReturnValue(1001);
    vi.spyOn(fs, 'statSync').mockReturnValue({
      gid: 998,
      uid: 0,
      isDirectory: () => false,
    } as unknown as fs.Stats);
    vi.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('EACCES');
    });
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await main();
    expect(write).toHaveBeenCalledWith(expect.stringContaining('uid 1000 (gid 1001)'));
    expect(write).toHaveBeenCalledWith(expect.stringContaining('group_add: ["998"]'));
    expect(process.exitCode).toBe(1);
  });
});

describe('isEntrypoint', () => {
  test('is true when argv[1] is this module', () => {
    expect(isEntrypoint(new URL('./entrypoint.ts', import.meta.url).href, ENTRYPOINT_SOURCE)).toBe(
      true,
    );
  });

  test('resolves a relative argv[1]', () => {
    const relative = path.relative(process.cwd(), ENTRYPOINT_SOURCE);
    expect(isEntrypoint(new URL('./entrypoint.ts', import.meta.url).href, relative)).toBe(true);
  });

  test('is false for another script or no script', () => {
    expect(
      isEntrypoint(new URL('./entrypoint.ts', import.meta.url).href, '/app/dist/index.js'),
    ).toBe(false);
    expect(isEntrypoint(new URL('./entrypoint.ts', import.meta.url).href, undefined)).toBe(false);
  });
});

describe('module load', () => {
  const originalArgv1 = process.argv[1];

  afterEach(() => {
    process.argv[1] = originalArgv1;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test('does not run main when imported by another module', async () => {
    vi.resetModules();
    const umask = vi.spyOn(process, 'umask').mockImplementation(() => 0);
    await import('./entrypoint.js');
    expect(umask).not.toHaveBeenCalled();
  });

  test('runs main when it is the process entry', async () => {
    vi.resetModules();
    vi.stubEnv('DD_WATCHER_ENTRYPOINTTEST_HOST', 'proxy.internal');
    const umask = vi.spyOn(process, 'umask').mockImplementation(() => 0);
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    vi.spyOn(process, 'getgid').mockReturnValue(1000);
    process.argv[1] = ENTRYPOINT_SOURCE;
    await import('./entrypoint.js');
    expect(umask).toHaveBeenCalledWith(0o077);
  });
});
