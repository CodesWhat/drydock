import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { configFileInterpolatedKeys, configFileSources } from '../index.js';
import {
  configurationRevision,
  matchingKeys,
  readEditorDocument,
  referencedPath,
  scalar,
  watcherSnapshot,
} from './editor-snapshot.js';
import { resetConfigFileLayer, setConfigFileLayer } from './layer.js';

const { mockState, mockReadFile } = vi.hoisted(() => ({
  mockState: { watcher: {} as Record<string, unknown> },
  mockReadFile: vi.fn(),
}));
vi.mock('../../registry/index.js', () => ({ getState: () => mockState }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: { ...actual, readFile: mockReadFile },
    readFile: mockReadFile,
  };
});

const CONFIG_PATH = '/virtual/drydock.yml';
const ONE_MIB = 1024 * 1024;

function pointAtConfigFile() {
  setConfigFileLayer({}, new Set(), { path: CONFIG_PATH, modifiedAt: '2026-01-01T00:00:00.000Z' });
}

async function load(raw: string | Buffer) {
  pointAtConfigFile();
  mockReadFile.mockResolvedValue(typeof raw === 'string' ? Buffer.from(raw) : raw);
  return readEditorDocument();
}

function loadedWatcher(overrides: Record<string, unknown> = {}) {
  mockState.watcher = {
    'docker.local': { name: 'local', configuration: { cron: '0 */6 * * *' }, ...overrides },
  };
}

type Document = Awaited<ReturnType<typeof readEditorDocument>>;
function fields(snapshot: ReturnType<typeof watcherSnapshot>, index = 0) {
  return snapshot.watchers[index].fields;
}

describe('editor-snapshot mutation guards', () => {
  const savedSources = { ...configFileSources };
  const savedInterpolated = new Set(configFileInterpolatedKeys);

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.watcher = {};
    resetConfigFileLayer();
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    configFileInterpolatedKeys.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigFileLayer();
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    Object.assign(configFileSources, savedSources);
    configFileInterpolatedKeys.clear();
    for (const key of savedInterpolated) configFileInterpolatedKeys.add(key);
  });

  describe('configurationRevision', () => {
    test('is a stable base64url digest that depends on the content, string or buffer', () => {
      const revision = configurationRevision('a: 1\n');
      expect(revision).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(configurationRevision(Buffer.from('a: 1\n'))).toBe(revision);
      expect(configurationRevision('a: 2\n')).not.toBe(revision);
    });
  });

  describe('readEditorDocument', () => {
    test('returns undefined when no configuration file was discovered', async () => {
      await expect(readEditorDocument()).resolves.toBeUndefined();
      expect(mockReadFile).not.toHaveBeenCalled();
    });

    test('returns undefined when the file is gone', async () => {
      pointAtConfigFile();
      mockReadFile.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      await expect(readEditorDocument()).resolves.toBeUndefined();
    });

    test('hides other read failures behind a generic message', async () => {
      pointAtConfigFile();
      mockReadFile.mockRejectedValue(
        Object.assign(new Error('/secret/path denied'), { code: 'EACCES' }),
      );
      await expect(readEditorDocument()).rejects.toThrow(
        'Unable to read configuration for editing',
      );
      mockReadFile.mockRejectedValue(new Error('no code'));
      await expect(readEditorDocument()).rejects.toThrow(
        'Unable to read configuration for editing',
      );
    });

    test('reads the discovered path and returns the raw text, document and revision', async () => {
      const raw = 'watcher:\n  local:\n    cron: "0 * * * *"\n';
      const document = await load(raw);
      expect(mockReadFile).toHaveBeenCalledWith(CONFIG_PATH);
      expect(document?.path).toBe(CONFIG_PATH);
      expect(document?.raw).toBe(raw);
      expect(document?.revision).toBe(configurationRevision(Buffer.from(raw)));
      expect(document?.doc.toJS()).toStrictEqual({ watcher: { local: { cron: '0 * * * *' } } });
    });

    test('accepts a file of exactly one MiB and rejects one byte more', async () => {
      const head = 'a: "';
      const tail = '"\n';
      const exact = `${head}${'x'.repeat(ONE_MIB - head.length - tail.length)}${tail}`;
      expect(Buffer.byteLength(exact)).toBe(ONE_MIB);
      await expect(load(exact)).resolves.toBeDefined();
      await expect(load(`${exact}\n`)).rejects.toThrow('Configuration is too large to edit');
    });

    test('rejects bytes that are not valid UTF-8', async () => {
      await expect(load(Buffer.from([0x61, 0x3a, 0x20, 0xff, 0xfe, 0x0a]))).rejects.toThrow(
        'Configuration must be UTF-8 text',
      );
    });

    test('rejects documents that are not a mapping', async () => {
      await expect(load('- a\n- b\n')).rejects.toThrow('Configuration must be a valid mapping');
      await expect(load('just text\n')).rejects.toThrow('Configuration must be a valid mapping');
      await expect(load('')).rejects.toThrow('Configuration must be a valid mapping');
    });

    test('rejects documents with syntax errors and duplicate keys', async () => {
      await expect(load('a: [1\n')).rejects.toThrow('Configuration must be a valid mapping');
      await expect(load('a: 1\na: 2\n')).rejects.toThrow('Configuration must be a valid mapping');
    });

    test('does not expand YAML merge keys', async () => {
      const document = await load('base: &b\n  x: 1\nother:\n  <<: *b\n');
      expect(document?.doc.toJS()).toStrictEqual({ base: { x: 1 }, other: { '<<': { x: 1 } } });
    });

    test('rejects documents that expand past the alias limit', async () => {
      const aliases = Array.from({ length: 101 }, () => '*a').join(', ');
      await expect(load(`a: &a [1]\nb: [${aliases}]\n`)).rejects.toThrow();
    });
  });

  describe('scalar', () => {
    test('accepts strings, booleans and finite numbers only', () => {
      expect(scalar('x')).toBe(true);
      expect(scalar('')).toBe(true);
      expect(scalar(false)).toBe(true);
      expect(scalar(0)).toBe(true);
      expect(scalar(1.5)).toBe(true);
      expect(scalar(Number.NaN)).toBe(false);
      expect(scalar(Number.POSITIVE_INFINITY)).toBe(false);
      expect(scalar(null)).toBe(false);
      expect(scalar(undefined)).toBe(false);
      expect(scalar({})).toBe(false);
      expect(scalar([])).toBe(false);
    });
  });

  describe('matchingKeys', () => {
    test('returns nothing for a non-map', () => {
      expect(matchingKeys(undefined, 'a')).toStrictEqual([]);
      expect(matchingKeys({ a: 1 }, 'a')).toStrictEqual([]);
    });

    test('returns the original spelling of every case-insensitive match', async () => {
      const document = await load('Local: 1\nlocal2: 2\nLOCAL: 3\n1: x\n');
      expect(matchingKeys(document?.doc.contents, 'local')).toStrictEqual(['Local', 'LOCAL']);
      expect(matchingKeys(document?.doc.contents, 'missing')).toStrictEqual([]);
    });
  });

  describe('referencedPath', () => {
    test('is false for an ordinary scalar and for a missing path', async () => {
      const document = await load('watcher:\n  local:\n    cron: "0 * * * *"\n');
      expect(referencedPath(document, ['watcher', 'local', 'cron'])).toBe(false);
      expect(referencedPath(document, ['watcher', 'other', 'cron'])).toBe(false);
      expect(referencedPath(undefined, ['watcher', 'local', 'cron'])).toBe(false);
    });

    test('is true when the path points at a mapping', async () => {
      const document = await load('watcher:\n  local:\n    cron: x\n');
      expect(referencedPath(document, ['watcher', 'local'])).toBe(true);
    });

    test('is true for a ${...} prefix and false when the reference is not at the start', async () => {
      const document = await load('a: "${A}/suffix"\nb: "x${B}"\n');
      expect(referencedPath(document, ['a'])).toBe(true);
      expect(referencedPath(document, ['b'])).toBe(false);
    });

    test('exact interpolation only counts a whole-scalar reference', async () => {
      const document = await load('a: "${A}/suffix"\nb: "${B}"\n');
      expect(referencedPath(document, ['a'], true)).toBe(false);
      expect(referencedPath(document, ['b'], true)).toBe(true);
    });

    test('is true for an alias node and for an alias along the path', async () => {
      const document = await load('base: &b\n  cron: x\nwatcher:\n  local: *b\nplain: *b\n');
      expect(referencedPath(document, ['plain'])).toBe(true);
      expect(referencedPath(document, ['watcher', 'local', 'cron'])).toBe(true);
    });

    test('is true when path segments are ambiguous in case', async () => {
      const document = await load('Watcher: {a: 1}\nwatcher: {b: 2}\n');
      expect(referencedPath(document, ['watcher', 'a'])).toBe(true);
    });

    test('matches path segments case-insensitively', async () => {
      const document = await load('Watcher:\n  Local:\n    Cron: "${C}"\n');
      expect(referencedPath(document, ['watcher', 'local', 'cron'])).toBe(true);
    });

    test('is true when a __FILE environment variable exists for the default key', async () => {
      const document = await load('watcher:\n  local:\n    cron: x\n');
      vi.stubEnv('DD_WATCHER_LOCAL_CRON__FILE', '/run/secrets/cron');
      expect(referencedPath(document, ['watcher', 'local', 'cron'])).toBe(true);
      expect(referencedPath(document, ['watcher', 'local', 'maintenancewindow'])).toBe(false);
    });

    test('an explicit env key list replaces the default one', async () => {
      const document = await load('watcher:\n  local:\n    cron: x\n');
      vi.stubEnv('DD_WATCHER_LOCAL_CRON__FILE', '/run/secrets/cron');
      expect(referencedPath(document, ['watcher', 'local', 'cron'], false, ['DD_OTHER'])).toBe(
        false,
      );
      vi.stubEnv('DD_OTHER__FILE', '/run/secrets/other');
      expect(referencedPath(document, ['watcher', 'local', 'cron'], false, ['DD_OTHER'])).toBe(
        true,
      );
    });

    test('is true when the file layer carries a __FILE key', async () => {
      const document = await load('a: 1\n');
      setConfigFileLayer({ DD_A__FILE: '/run/secrets/a' }, new Set(), undefined);
      expect(referencedPath(document, ['a'])).toBe(true);
    });

    test('is true for interpolated keys, from the layer and from the shared set', async () => {
      const document = await load('a: 1\nb: 2\nc: 3\n');
      setConfigFileLayer({}, new Set(['DD_A']), undefined);
      expect(referencedPath(document, ['a'])).toBe(true);
      expect(referencedPath(document, ['c'])).toBe(false);
      configFileInterpolatedKeys.add('DD_B');
      expect(referencedPath(document, ['b'])).toBe(true);
    });

    test('derives the default env key by upper-casing and joining the path with underscores', async () => {
      const document = await load('a: 1\n');
      vi.stubEnv('DD_WATCHER_LOCAL_CRON__FILE', 'x');
      expect(referencedPath(document, ['watcher', 'local', 'cron'])).toBe(true);
      expect(referencedPath(document, ['watcher', 'local-cron'])).toBe(false);
    });
  });

  describe('watcherSnapshot', () => {
    const FILE = 'watcher:\n  local:\n    cron: "0 */6 * * *"\n';

    test('with no document, reports the file as unavailable and each field as default', () => {
      loadedWatcher();
      const snapshot = watcherSnapshot(undefined);
      expect(snapshot.available).toBe(false);
      expect(snapshot).toHaveProperty('readOnlyReason', 'configuration-file-unavailable');
      expect(snapshot).not.toHaveProperty('revision');
      expect(snapshot.watchers).toHaveLength(1);
      expect(snapshot.watchers[0]).toMatchObject({ id: 'docker.local', name: 'local' });
      expect(fields(snapshot)).toStrictEqual({
        cron: {
          present: false,
          source: 'default',
          readOnlyReason: 'configuration-file-unavailable',
          effectiveValue: '0 */6 * * *',
        },
        maintenancewindow: {
          present: false,
          source: 'default',
          readOnlyReason: 'configuration-file-unavailable',
        },
        maintenancewindowtz: {
          present: false,
          source: 'default',
          readOnlyReason: 'configuration-file-unavailable',
        },
        maintenancewindowscope: {
          present: false,
          source: 'default',
          readOnlyReason: 'configuration-file-unavailable',
        },
      });
    });

    test('with a document, reports availability and revision and describes a file-owned field', async () => {
      loadedWatcher();
      const document = await load(FILE);
      const snapshot = watcherSnapshot(document);
      expect(snapshot.available).toBe(true);
      expect(snapshot).toHaveProperty('revision', document?.revision);
      expect(snapshot).not.toHaveProperty('readOnlyReason');
      expect(fields(snapshot).cron).toStrictEqual({
        present: true,
        source: 'file',
        path: ['watcher', 'local', 'cron'],
        value: '0 */6 * * *',
        effectiveValue: '0 */6 * * *',
      });
    });

    test('offers a path for absent fields of a watcher that is in the file', async () => {
      loadedWatcher();
      const document = await load(FILE);
      expect(fields(watcherSnapshot(document)).maintenancewindow).toStrictEqual({
        present: false,
        source: 'default',
        path: ['watcher', 'local', 'maintenancewindow'],
      });
    });

    test('keeps the file spelling of the section and watcher keys in the path', async () => {
      loadedWatcher();
      const document = await load('Watcher:\n  Local:\n    Cron: "0 */6 * * *"\n');
      const cron = fields(watcherSnapshot(document)).cron;
      expect(cron.path).toStrictEqual(['Watcher', 'Local', 'Cron']);
      expect(cron.value).toBe('0 */6 * * *');
    });

    test('flags a watcher that is not in the file', async () => {
      loadedWatcher();
      const document = await load('watcher:\n  other:\n    cron: x\n');
      expect(fields(watcherSnapshot(document)).cron).toStrictEqual({
        present: false,
        source: 'default',
        readOnlyReason: 'watcher-not-in-file',
        effectiveValue: '0 */6 * * *',
      });
    });

    test('flags a watcher when the file has no watcher section', async () => {
      loadedWatcher();
      const document = await load('server:\n  port: 1\n');
      expect(fields(watcherSnapshot(document)).cron).toHaveProperty(
        'readOnlyReason',
        'watcher-not-in-file',
      );
    });

    test('flags a watcher when the section key appears twice with different case', async () => {
      loadedWatcher();
      const document = await load(
        'Watcher:\n  local:\n    cron: a\nwatcher:\n  local:\n    cron: b\n',
      );
      expect(fields(watcherSnapshot(document)).cron).toHaveProperty(
        'readOnlyReason',
        'watcher-not-in-file',
      );
    });

    test('flags a watcher whose name appears twice with different case', async () => {
      loadedWatcher();
      const document = await load('watcher:\n  Local:\n    cron: a\n  local:\n    cron: b\n');
      expect(fields(watcherSnapshot(document)).cron).toHaveProperty(
        'readOnlyReason',
        'watcher-not-in-file',
      );
    });

    test('flags a watcher entry that is not a mapping', async () => {
      loadedWatcher();
      const document = await load('watcher:\n  local: disabled\n');
      expect(fields(watcherSnapshot(document)).cron).toHaveProperty(
        'readOnlyReason',
        'watcher-not-in-file',
      );
    });

    test('marks agent watchers read-only, names the agent and omits values', async () => {
      loadedWatcher({ agent: 'edge-1' });
      const document = await load(FILE);
      const snapshot = watcherSnapshot(document);
      expect(snapshot.watchers[0]).toHaveProperty('agent', 'edge-1');
      expect(fields(snapshot).cron).toStrictEqual({
        present: true,
        source: 'file',
        readOnlyReason: 'agent-watcher',
      });
    });

    test('does not add an agent key for local watchers', async () => {
      loadedWatcher();
      const snapshot = watcherSnapshot(await load(FILE));
      expect(snapshot.watchers[0]).not.toHaveProperty('agent');
    });

    test('maps maintenance window aliases in the file onto their fields', async () => {
      loadedWatcher({
        configuration: { cron: '0 * * * *', maintenancewindow: '* * * * *' },
      });
      const document = await load(
        'watcher:\n  local:\n    maintenance:\n      window: "* * * * *"\n      window_tz: UTC\n    cron: x\n',
      );
      const result = fields(watcherSnapshot(document));
      expect(result.maintenancewindow).toStrictEqual({
        present: true,
        source: 'file',
        path: ['watcher', 'local', 'maintenance', 'window'],
        value: '* * * * *',
        effectiveValue: '* * * * *',
      });
      expect(result.cron.path).toStrictEqual(['watcher', 'local', 'cron']);
    });

    test('flags a field declared through two aliases as ambiguous', async () => {
      loadedWatcher();
      const document = await load(
        'watcher:\n  local:\n    maintenancewindow: a\n    maintenance:\n      window: b\n',
      );
      expect(fields(watcherSnapshot(document)).maintenancewindow).toStrictEqual({
        present: true,
        source: 'file',
        readOnlyReason: 'ambiguous-field-alias',
      });
    });

    test('ignores non-string keys and unrelated nested maps when collecting field paths', async () => {
      loadedWatcher();
      const document = await load(
        'watcher:\n  local:\n    1: x\n    extra:\n      cron: nested\n    cron: top\n',
      );
      const cron = fields(watcherSnapshot(document)).cron;
      expect(cron.path).toStrictEqual(['watcher', 'local', 'cron']);
      expect(cron.value).toBe('top');
    });

    test('treats a ${...} value as a read-only reference without values', async () => {
      loadedWatcher();
      const document = await load('watcher:\n  local:\n    cron: "${CRON}"\n');
      expect(fields(watcherSnapshot(document)).cron).toStrictEqual({
        present: true,
        source: 'reference',
        readOnlyReason: 'referenced-field',
      });
    });

    test('treats a __FILE environment variable as a reference', async () => {
      loadedWatcher();
      vi.stubEnv('DD_WATCHER_LOCAL_CRON__FILE', '/run/secrets/cron');
      const document = await load(FILE);
      expect(fields(watcherSnapshot(document)).cron).toStrictEqual({
        present: true,
        source: 'reference',
        readOnlyReason: 'referenced-field',
      });
    });

    test('a real environment value owns the field outright, even over a file reference', async () => {
      loadedWatcher();
      vi.stubEnv('DD_WATCHER_LOCAL_CRON', '0 1 * * *');
      const document = await load('watcher:\n  local:\n    cron: "${CRON}"\n');
      expect(fields(watcherSnapshot(document)).cron).toStrictEqual({
        present: true,
        source: 'env',
        readOnlyReason: 'environment-owned',
        value: '${CRON}',
        effectiveValue: '0 */6 * * *',
      });
    });

    test('an environment-sourced key marks the field environment-owned', async () => {
      loadedWatcher();
      configFileSources.DD_WATCHER_LOCAL_CRON = 'env';
      const result = fields(watcherSnapshot(await load(FILE)));
      expect(result.cron).toMatchObject({
        source: 'env',
        readOnlyReason: 'environment-owned',
      });
      expect(result.cron).not.toHaveProperty('path');
      expect(result.maintenancewindow).not.toHaveProperty('readOnlyReason');
    });

    test('a file-sourced key does not mark the field environment-owned', async () => {
      loadedWatcher();
      configFileSources.DD_WATCHER_LOCAL_CRON = 'file';
      expect(fields(watcherSnapshot(await load(FILE))).cron).not.toHaveProperty('readOnlyReason');
    });

    test('maintenance alias environment variables own only their own field', async () => {
      loadedWatcher();
      vi.stubEnv('DD_WATCHER_LOCAL_MAINTENANCE_WINDOW_TZ', 'UTC');
      const result = fields(watcherSnapshot(await load(FILE)));
      expect(result.maintenancewindowtz).toMatchObject({
        source: 'env',
        readOnlyReason: 'environment-owned',
      });
      expect(result.maintenancewindow).not.toHaveProperty('readOnlyReason');
      expect(result.maintenancewindowscope).not.toHaveProperty('readOnlyReason');
      expect(result.cron).not.toHaveProperty('readOnlyReason');
    });

    test('the canonical environment key of a field owns it', async () => {
      loadedWatcher();
      vi.stubEnv('DD_WATCHER_LOCAL_MAINTENANCEWINDOWSCOPE', 'all');
      const result = fields(watcherSnapshot(await load(FILE)));
      expect(result.maintenancewindowscope).toMatchObject({ readOnlyReason: 'environment-owned' });
    });

    test('omits an effective value that is not a scalar and a file value that is not a scalar', async () => {
      loadedWatcher({ configuration: { cron: { nested: true } } });
      const document = await load('watcher:\n  local:\n    cron: [a, b]\n');
      expect(fields(watcherSnapshot(document)).cron).toStrictEqual({
        present: true,
        source: 'file',
        path: ['watcher', 'local', 'cron'],
      });
    });

    test('reports non-string scalar file values as they are', async () => {
      loadedWatcher({ configuration: { cron: 5 } });
      const document = await load(
        'watcher:\n  local:\n    cron: 5\n    maintenancewindow: false\n',
      );
      const result = fields(watcherSnapshot(document));
      expect(result.cron).toMatchObject({ value: 5, effectiveValue: 5 });
      expect(result.maintenancewindow).toMatchObject({ value: false });
    });

    test('lists every watcher with its own fields', async () => {
      mockState.watcher = {
        'docker.local': { name: 'local', configuration: { cron: 'a' } },
        'docker.remote': { name: 'remote', configuration: { cron: 'b' } },
      };
      const document: Document = await load(
        'watcher:\n  local:\n    cron: a\n  remote:\n    cron: b\n',
      );
      const snapshot = watcherSnapshot(document);
      expect(snapshot.watchers.map((w) => w.id)).toStrictEqual(['docker.local', 'docker.remote']);
      expect(fields(snapshot, 1).cron.path).toStrictEqual(['watcher', 'remote', 'cron']);
    });
  });
});
