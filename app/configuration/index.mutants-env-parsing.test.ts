import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setWarnLogger } from '../log/warn.js';
import * as configuration from './index.js';

// Pins DD_* env parsing behavior that Stryker flagged as unverified: secret file
// warnings, watcher alias normalization, trigger merging and base path normalization.

let envSnapshot: Record<string, string | undefined>;
let secretPathsSnapshot: Record<string, string>;

beforeEach(() => {
  envSnapshot = { ...configuration.ddEnvVars };
  secretPathsSnapshot = { ...configuration.configFileSecretPaths };
});

afterEach(() => {
  for (const key of Object.keys(configuration.ddEnvVars)) {
    delete configuration.ddEnvVars[key];
  }
  Object.assign(configuration.ddEnvVars, envSnapshot);
  for (const key of Object.keys(configuration.configFileSecretPaths)) {
    delete configuration.configFileSecretPaths[key];
  }
  Object.assign(configuration.configFileSecretPaths, secretPathsSnapshot);
  setWarnLogger({ warn: (message: string) => console.warn(message) });
  vi.restoreAllMocks();
});

function mockSecretHandle(options: { size: number; mode: number; reads?: string[] }) {
  const reads = [...(options.reads ?? [])];
  return {
    stat: vi.fn().mockResolvedValue({
      size: options.size,
      mode: options.mode,
      isFile: () => true,
    }),
    read: vi.fn().mockImplementation(async (buffer: Buffer) => {
      const next = reads.shift();
      if (next === undefined) {
        return { bytesRead: 0, buffer };
      }
      const value = Buffer.from(next);
      value.copy(buffer);
      return { bytesRead: value.length, buffer };
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('replaceSecrets size and permission handling', () => {
  test('rejects a secret whose stat size is over the limit without reading it', async () => {
    const handle = mockSecretHandle({ size: 1024 * 1024 + 1, mode: 0o600, reads: ['tiny'] });
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );

    await expect(
      configuration.replaceSecrets({ DD_BIG__FILE: '/run/secrets/big' }),
    ).rejects.toThrow('Secret file for DD_BIG__FILE exceeds maximum size of 1048576 bytes');
    expect(handle.read).not.toHaveBeenCalled();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  test('accepts a secret exactly at the size limit by stat', async () => {
    const handle = mockSecretHandle({ size: 1024 * 1024, mode: 0o600, reads: ['edge'] });
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );
    const vars: Record<string, string | undefined> = { DD_EDGE__FILE: '/run/secrets/edge' };

    await configuration.replaceSecrets(vars);

    expect(vars.DD_EDGE).toBe('edge');
  });

  test('reads an oversized secret in 64 KiB chunks and probes the limit with a single byte', async () => {
    const lengths: number[] = [];
    const handle = {
      stat: vi.fn().mockResolvedValue({ size: 10, mode: 0o100600, isFile: () => true }),
      read: vi.fn().mockImplementation(async (buffer: Buffer, _offset: number, length: number) => {
        lengths.push(length);
        buffer.fill('x', 0, length);
        return { bytesRead: length, buffer };
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );

    await expect(
      configuration.replaceSecrets({ DD_GROW__FILE: '/run/secrets/grow' }),
    ).rejects.toThrow('exceeds maximum size of 1048576 bytes');

    expect(lengths).toHaveLength(17);
    expect(lengths.slice(0, 16).every((length) => length === 64 * 1024)).toBe(true);
    expect(lengths[16]).toBe(1);
  });

  test('warns with the full, zero-padded permission message for a group-readable secret', async () => {
    const warn = vi.fn();
    setWarnLogger({ warn });
    // 0o040: group read only, so the octal string is "40" and must be padded to "040".
    const handle = mockSecretHandle({ size: 4, mode: 0o100040, reads: ['abcd'] });
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );
    const vars: Record<string, string | undefined> = { DD_PADDED__FILE: '/run/secrets/padded' };

    await configuration.replaceSecrets(vars);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      'Secret file "/run/secrets/padded" (DD_PADDED__FILE) is readable by group or others ' +
        '(mode 0040). Restrict permissions with: chmod 600 "/run/secrets/padded"',
    );
    expect(vars.DD_PADDED).toBe('abcd');
  });

  test('does not warn for an owner-only secret', async () => {
    const warn = vi.fn();
    setWarnLogger({ warn });
    const handle = mockSecretHandle({ size: 4, mode: 0o100600, reads: ['abcd'] });
    vi.spyOn(fs.promises, 'open').mockResolvedValue(
      handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>,
    );

    await configuration.replaceSecrets({ DD_PRIVATE__FILE: '/run/secrets/private' });

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('applyConfigurationReload secret paths', () => {
  test('removes a secret path whose delta value is undefined instead of leaving an undefined entry', () => {
    configuration.configFileSecretPaths.DD_RELOAD_SECRET = '/run/secrets/old';

    configuration.applyConfigurationReload({}, {}, new Set(), { DD_RELOAD_SECRET: undefined });

    expect(Object.hasOwn(configuration.configFileSecretPaths, 'DD_RELOAD_SECRET')).toBe(false);
  });

  test('stores a secret path whose delta value is set', () => {
    configuration.applyConfigurationReload({}, {}, new Set(), {
      DD_RELOAD_SECRET: '/run/secrets/new',
    });

    expect(configuration.configFileSecretPaths.DD_RELOAD_SECRET).toBe('/run/secrets/new');
  });
});

describe('configFileSecretPaths from a config file layer', () => {
  async function withConfigFileLayer<T>(
    layer: Record<string, string>,
    run: (fresh: typeof configuration) => Promise<T>,
  ): Promise<T> {
    vi.resetModules();
    const { setConfigFileLayer } = await import('./file/layer.js');
    setConfigFileLayer(layer);
    const fresh = await import('./index.js');
    return run(fresh);
  }

  function writeSecret(name: string, value: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `drydock-${name}-`));
    tempDirs.push(dir);
    const secretPath = path.join(dir, 'secret.txt');
    fs.writeFileSync(secretPath, value, { mode: 0o600 });
    fs.chmodSync(secretPath, 0o600);
    return secretPath;
  }

  const tempDirs: string[] = [];

  afterEach(() => {
    delete process.env.DD_FSPATHS_ENV__FILE;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('only __FILE keys are recorded as secret paths, not every file-supplied setting', async () => {
    await withConfigFileLayer({ DD_SERVER_NAME: 'from-file' }, async (fresh) => {
      expect(fresh.configFileSources.DD_SERVER_NAME).toBe('file');
      expect(fresh.configFileSecretPaths).toStrictEqual({});
    });
  });

  test('a file-supplied __FILE setting is recorded under its setting key', async () => {
    const secretPath = writeSecret('fspaths-file', 'from-file-secret\n');

    await withConfigFileLayer({ DD_FSPATHS_FILE__FILE: secretPath }, async (fresh) => {
      expect(fresh.configFileSecretPaths).toStrictEqual({ DD_FSPATHS_FILE: secretPath });
      expect(fresh.ddEnvVars.DD_FSPATHS_FILE).toBe('from-file-secret');
    });
  });

  test('an environment-owned __FILE setting is not recorded even when the file names the same path', async () => {
    const secretPath = writeSecret('fspaths-env', 'from-env-secret');
    process.env.DD_FSPATHS_ENV__FILE = secretPath;

    await withConfigFileLayer({ DD_FSPATHS_ENV__FILE: secretPath }, async (fresh) => {
      expect(fresh.configFileSources.DD_FSPATHS_ENV).toBe('env');
      expect(fresh.configFileSecretPaths).toStrictEqual({});
      expect(fresh.ddEnvVars.DD_FSPATHS_ENV).toBe('from-env-secret');
    });
  });
});

describe('watcher env alias normalization', () => {
  function watcherEntries() {
    return Object.values(configuration.getWatcherConfigurations());
  }

  test('maintenance aliases on a non-watcher key do not create a watcher', () => {
    configuration.ddEnvVars.DD_REGISTRY_ABC_MAINTENANCE_WINDOW = '0 5 * * *';
    configuration.ddEnvVars.DD_REGISTRY_ABC_MAINTENANCE_WINDOW_TZ = 'Europe/Paris';
    configuration.ddEnvVars.DD_REGISTRY_ABC_MAINTENANCE_WINDOW_SCOPE = 'scan';

    const entries = watcherEntries();

    expect(entries.some((entry) => entry.maintenancewindow === '0 5 * * *')).toBe(false);
    expect(entries.some((entry) => entry.maintenancewindowtz === 'Europe/Paris')).toBe(false);
    expect(entries.some((entry) => entry.maintenancewindowscope === 'scan')).toBe(false);
  });

  test('an unset bare watcher does not interrupt alias parsing for another watcher', () => {
    configuration.ddEnvVars.DD_WATCHER_ABSENT = undefined;
    configuration.ddEnvVars.DD_WATCHER_SIDE_MAINTENANCE_WINDOW = '0 5 * * *';
    configuration.ddEnvVars.DD_WATCHER_SIDE_MATURITY_MODE = 'all';
    configuration.ddEnvVars.DD_WATCHER_SIDE_DISCOVERY_SETTLE_MS = '3000';

    const watchers = configuration.getWatcherConfigurations();

    expect(Object.hasOwn(watchers, 'absent')).toBe(false);
    expect(watchers.side).toEqual({
      maintenancewindow: '0 5 * * *',
      maturitymode: 'all',
      discoverysettlems: '3000',
    });
  });

  test('a watcher maintenance alias with an undefined value leaves no alias key behind', () => {
    configuration.ddEnvVars.DD_WATCHER_UNDEFMAINT_MAINTENANCE_WINDOW = undefined;

    const watchers = configuration.getWatcherConfigurations();

    expect(Object.hasOwn(watchers.undefmaint ?? {}, 'maintenancewindow')).toBe(false);
  });

  test('maturity aliases on a non-watcher key do not create a watcher', () => {
    configuration.ddEnvVars.DD_REGISTRY_ABC_MATURITY_MODE = 'registry-mode';
    configuration.ddEnvVars.DD_REGISTRY_ABC_MATURITY_MIN_AGE_DAYS = '41';

    const entries = watcherEntries();

    expect(entries.some((entry) => entry.maturitymode === 'registry-mode')).toBe(false);
    expect(entries.some((entry) => entry.maturityminagedays === '41')).toBe(false);
  });

  test('a watcher maturity alias with an undefined value leaves no alias key behind', () => {
    configuration.ddEnvVars.DD_WATCHER_UNDEFMAT_MATURITY_MODE = undefined;

    const watchers = configuration.getWatcherConfigurations();

    expect(Object.hasOwn(watchers.undefmat ?? {}, 'maturitymode')).toBe(false);
  });

  test('discovery aliases on a non-watcher key do not create a watcher', () => {
    configuration.ddEnvVars.DD_REGISTRY_ABC_DISCOVERY_SETTLE_MS = '777';

    expect(watcherEntries().some((entry) => entry.discoverysettlems === '777')).toBe(false);
  });

  test('a watcher discovery alias with an undefined value leaves no alias key behind', () => {
    configuration.ddEnvVars.DD_WATCHER_UNDEFDISC_DISCOVERY_SETTLE_MS = undefined;

    const watchers = configuration.getWatcherConfigurations();

    expect(Object.hasOwn(watchers.undefdisc ?? {}, 'discoverysettlems')).toBe(false);
  });

  test('a discovery alias creates its watcher when the generic env walk did not', () => {
    // Lower-case keys are skipped by get() (case-sensitive prefix) but still honored by the alias pass.
    configuration.ddEnvVars.dd_watcher_lowdisc_discovery_settle_ms = '1500';

    const watchers = configuration.getWatcherConfigurations();

    expect(watchers.lowdisc).toStrictEqual({ discoverysettlems: '1500' });
  });

  test('a discovery alias keeps the other settings of an existing watcher', () => {
    configuration.ddEnvVars.DD_WATCHER_KEEPDISC_SOCKET = '/var/run/keep.sock';
    configuration.ddEnvVars.DD_WATCHER_KEEPDISC_DISCOVERY_SETTLE_MS = '250';

    const watchers = configuration.getWatcherConfigurations();

    expect(watchers.keepdisc).toStrictEqual({
      socket: '/var/run/keep.sock',
      discoverysettlems: '250',
    });
  });
});

describe('getTriggerConfigurations merge edge cases', () => {
  test('a null notification value replaces an action record instead of being deep-merged', () => {
    configuration.ddEnvVars.DD_ACTION_NULLMERGE_TARGET = 'docker';
    configuration.ddEnvVars.DD_NOTIFICATION_NULLMERGE = null as unknown as string;

    let result: ReturnType<typeof configuration.getTriggerConfigurations> | undefined;
    expect(() => {
      result = configuration.getTriggerConfigurations();
    }).not.toThrow();
    expect(result?.nullmerge).toBeNull();
  });
});

describe('normalizeServerBasePath', () => {
  test.each([
    ['', ''],
    ['/', ''],
    ['///', ''],
    ['  ', ''],
    ['  /  ', ''],
    ['/drydock', '/drydock'],
    ['  /drydock  ', '/drydock'],
    ['drydock', '/drydock'],
    ['foo/bar', '/foo/bar'],
    ['//drydock', '/drydock'],
    ['/drydock/', '/drydock'],
    ['/drydock//', '/drydock'],
    ['///a/b///', '/a/b'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(configuration.normalizeServerBasePath(input)).toBe(expected);
  });

  test.each([['/a b'], ['/a?b'], ['/../etc'], ['/a/../b'], ['/a//b']])('rejects %j', (input) => {
    expect(configuration.normalizeServerBasePath(input)).toBeUndefined();
  });
});

describe('getVersion package.json candidates', () => {
  async function importFreshConfiguration() {
    vi.resetModules();
    return import('./index.js');
  }

  test('reads package.json as utf-8 text', async () => {
    const fresh = await importFreshConfiguration();
    delete fresh.ddEnvVars.DD_VERSION;
    const readFileSpy = vi
      .spyOn(fs, 'readFileSync')
      .mockReturnValueOnce(JSON.stringify({ version: '4.5.6' }));

    expect(fresh.getVersion()).toBe('4.5.6');
    expect(readFileSpy).toHaveBeenCalledWith(expect.any(URL), 'utf-8');
  });

  test('falls back to the package.json two directories up when the first candidate cannot be read', async () => {
    const fresh = await importFreshConfiguration();
    delete fresh.ddEnvVars.DD_VERSION;
    const requested: string[] = [];
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown) => {
      requested.push(fileURLToPath(target as URL));
      if (requested.length === 1) {
        throw new Error('ENOENT');
      }
      return JSON.stringify({ version: '7.8.9' });
    }) as typeof fs.readFileSync);

    expect(fresh.getVersion()).toBe('7.8.9');
    expect(requested).toStrictEqual([
      path.resolve(__dirname, '../package.json'),
      path.resolve(__dirname, '../../package.json'),
    ]);
  });

  test('skips a candidate whose version is only whitespace', async () => {
    const fresh = await importFreshConfiguration();
    delete fresh.ddEnvVars.DD_VERSION;
    vi.spyOn(fs, 'readFileSync')
      .mockReturnValueOnce(JSON.stringify({ version: '   ' }))
      .mockReturnValueOnce(JSON.stringify({ version: '3.1.4' }));

    expect(fresh.getVersion()).toBe('3.1.4');
  });
});
