import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configFileInterpolatedKeys, configFileSources, ddEnvVars } from '../index.js';
import {
  getWatcherEditSnapshot,
  writeActionEdits,
  writeNotificationTriggerEdits,
  writeWatcherEdits,
} from './editor.js';
import { resetConfigFileLayer, setConfigFileLayer } from './layer.js';

const { mockState, mockReload } = vi.hoisted(() => ({
  mockState: { watcher: {} as Record<string, unknown> },
  mockReload: vi.fn(),
}));
vi.mock('../../registry/index.js', () => ({ getState: () => mockState }));
vi.mock('./reload.js', () => ({
  reloadConfiguration: (...args: unknown[]) => mockReload(...args),
}));

const REVISION = 'a'.repeat(43);
const CRON_PATH = ['watcher', 'local', 'cron'];

describe('configuration editor request and result contracts', () => {
  let directory: string;
  let configPath: string;
  let current: typeof ddEnvVars;
  let sources: typeof configFileSources;
  let interpolated: Set<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-editor-mutants-'));
    configPath = path.join(directory, 'drydock.yml');
    current = { ...ddEnvVars };
    sources = { ...configFileSources };
    interpolated = new Set(configFileInterpolatedKeys);
    configFileInterpolatedKeys.clear();
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    mockState.watcher = {
      'docker.local': {
        name: 'local',
        configuration: { cron: '0 */6 * * *' },
      },
    };
    mockReload.mockResolvedValue({
      applied: true,
      errors: [],
      diff: { changed: [], reload: [], restart: [] },
      reconcile: { added: [], changed: [], removed: [], unchanged: [], errors: [] },
      orphanedRules: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    Object.assign(ddEnvVars, current);
    Object.assign(configFileSources, sources);
    configFileInterpolatedKeys.clear();
    for (const key of interpolated) configFileInterpolatedKeys.add(key);
    resetConfigFileLayer();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function fixture(raw = 'watcher:\n  local:\n    cron: "0 */6 * * *"\n') {
    fs.writeFileSync(configPath, raw, { mode: 0o600 });
    setConfigFileLayer({}, new Set(), { path: configPath, modifiedAt: new Date().toISOString() });
  }

  function refusalErrors(message: string) {
    return [{ path: 'document', envKey: 'DD_CONFIG_FILE', message }];
  }

  function cronEdit(revision: string, value: string) {
    return { revision, changes: [{ path: CRON_PATH, operation: 'set', value }] };
  }

  test('refuses an edit that would make the file too large to load again', async () => {
    const body = 'watcher:\n  local:\n    cron: "0 * * * *"\n';
    const original = `# ${'x'.repeat(1024 * 1024 - body.length - '# \n'.length)}\n${body}`;
    fixture(original);
    const { revision } = await getWatcherEditSnapshot();

    const outcome = await writeWatcherEdits(cronEdit(revision as string, '0 */12 * * *'));

    expect(outcome).toMatchObject({
      status: 400,
      saved: false,
      errors: refusalErrors('The configuration file would be larger than 1 MiB'),
    });
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(original);
    expect(mockReload).not.toHaveBeenCalled();
  });

  describe('request shape', () => {
    test('refuses a callable request that carries valid-looking properties', async () => {
      const request = Object.assign(() => undefined, cronEdit(REVISION, '0 */8 * * *'));
      expect(await writeWatcherEdits(request)).toMatchObject({ status: 400 });
    });

    test('refuses a callable change that carries valid-looking properties', async () => {
      const change = Object.assign(() => undefined, {
        path: CRON_PATH,
        operation: 'set',
        value: '0 */8 * * *',
      });
      expect(await writeWatcherEdits({ revision: REVISION, changes: [change] })).toMatchObject({
        status: 400,
      });
    });

    test.each([
      ['a leading extra character', `!${'a'.repeat(43)}`],
      ['a trailing extra character', `${'a'.repeat(43)}!`],
      ['a revision that is too short', 'a'.repeat(42)],
    ])('refuses %s in the revision', async (_name, revision) => {
      fixture();
      expect(await writeWatcherEdits(cronEdit(revision, '0 */8 * * *'))).toMatchObject({
        status: 400,
        saved: false,
      });
    });

    test('refuses a revision that is not a string even when its string form looks valid', async () => {
      fixture();
      expect(
        await writeWatcherEdits({
          revision: [REVISION],
          changes: [{ path: CRON_PATH, operation: 'set', value: '0 */8 * * *' }],
        }),
      ).toMatchObject({ status: 400, saved: false });
    });

    test('accepts a base64url revision with dashes and underscores past the shape check', async () => {
      fixture();
      expect(await writeWatcherEdits(cronEdit(`-_${'a'.repeat(41)}`, '0 */8 * * *'))).toMatchObject(
        { status: 409 },
      );
    });

    test('allows up to 32 changes and refuses 33', async () => {
      fixture();
      const changes = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          path: ['watcher', 'local', `field${index}`],
          operation: 'remove',
        }));
      expect(await writeWatcherEdits({ revision: REVISION, changes: changes(32) })).toMatchObject({
        status: 409,
      });
      expect(await writeWatcherEdits({ revision: REVISION, changes: changes(33) })).toMatchObject({
        status: 400,
      });
    });

    test('allows paths of five segments and refuses six', async () => {
      fixture();
      expect(
        await writeWatcherEdits({
          revision: REVISION,
          changes: [{ path: ['a', 'b', 'c', 'd', 'e'], operation: 'remove' }],
        }),
      ).toMatchObject({ status: 409 });
      expect(
        await writeWatcherEdits({
          revision: REVISION,
          changes: [{ path: ['a', 'b', 'c', 'd', 'e', 'f'], operation: 'remove' }],
        }),
      ).toMatchObject({ status: 400 });
    });

    test.each(['constructor', 'prototype', '__proto__', 'Constructor', 'PROTOTYPE', '__PROTO__'])(
      'refuses the reserved path segment %s',
      async (part) => {
        fixture();
        expect(
          await writeWatcherEdits({
            revision: REVISION,
            changes: [{ path: ['watcher', part, 'cron'], operation: 'remove' }],
          }),
        ).toMatchObject({ status: 400 });
      },
    );

    test('accepts a segment that merely contains a reserved word', async () => {
      fixture();
      expect(
        await writeWatcherEdits({
          revision: REVISION,
          changes: [{ path: ['watcher', 'constructors', 'cron'], operation: 'remove' }],
        }),
      ).toMatchObject({ status: 409 });
    });

    test.each([
      ['a shorter path after a longer one', ['watcher', 'local', 'cron', 'nested'], CRON_PATH],
      ['a longer path after a shorter one', CRON_PATH, ['watcher', 'local', 'cron', 'nested']],
      ['an identical path', CRON_PATH, CRON_PATH],
    ])('refuses overlapping paths: %s', async (_name, first, second) => {
      fixture();
      expect(
        await writeWatcherEdits({
          revision: REVISION,
          changes: [
            { path: first, operation: 'remove' },
            { path: second, operation: 'remove' },
          ],
        }),
      ).toMatchObject({ status: 400 });
    });

    test('keeps sibling paths that share a prefix apart', async () => {
      fixture();
      expect(
        await writeWatcherEdits({
          revision: REVISION,
          changes: [
            { path: ['watcher', 'local', 'cron'], operation: 'remove' },
            { path: ['watcher', 'local', 'cronx'], operation: 'remove' },
            { path: ['watcher', 'other', 'cron'], operation: 'remove' },
          ],
        }),
      ).toMatchObject({ status: 409 });
    });
  });

  describe('refusal payloads', () => {
    test('a 400 refusal is an unsaved, unapplied document-level error', async () => {
      expect(await writeWatcherEdits(null)).toEqual({
        status: 400,
        saved: false,
        applied: false,
        revision: undefined,
        changedKeys: [],
        restartRequired: [],
        errors: refusalErrors('Invalid watcher edit request'),
      });
    });

    test('names the missing configuration file', async () => {
      expect(await writeWatcherEdits(cronEdit(REVISION, '0 */8 * * *'))).toEqual({
        status: 409,
        saved: false,
        applied: false,
        revision: undefined,
        changedKeys: [],
        restartRequired: [],
        errors: refusalErrors('No configuration file is available to edit'),
      });
    });

    test('names a stale revision', async () => {
      fixture();
      const result = await writeWatcherEdits(cronEdit(REVISION, '0 */8 * * *'));
      expect(result).toMatchObject({ status: 409, saved: false, applied: false });
      expect(result.errors).toEqual(refusalErrors('Configuration changed; reload the editor'));
    });

    test('names a field that is not editable and writes nothing', async () => {
      fixture();
      const raw = fs.readFileSync(configPath, 'utf8');
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits({
        revision: snapshot.revision,
        changes: [{ path: ['watcher', 'local', 'socket'], operation: 'set', value: '/x' }],
      });
      expect(result).toMatchObject({ status: 409, saved: false });
      expect(result.errors).toEqual(refusalErrors('A requested field is not editable'));
      expect(fs.readFileSync(configPath, 'utf8')).toBe(raw);
    });

    test('refuses the whole request when only one of its fields is editable', async () => {
      fixture();
      const raw = fs.readFileSync(configPath, 'utf8');
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits({
        revision: snapshot.revision,
        changes: [
          { path: CRON_PATH, operation: 'set', value: '0 */8 * * *' },
          { path: ['watcher', 'local', 'socket'], operation: 'set', value: '/x' },
        ],
      });
      expect(result).toMatchObject({ status: 409, saved: false });
      expect(fs.readFileSync(configPath, 'utf8')).toBe(raw);
      expect(mockReload).not.toHaveBeenCalled();
    });

    test('refuses a field path that the first of two edits allows but the second does not', async () => {
      fixture();
      const raw = fs.readFileSync(configPath, 'utf8');
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits({
        revision: snapshot.revision,
        changes: [
          { path: ['watcher', 'local', 'socket'], operation: 'set', value: '/x' },
          { path: CRON_PATH, operation: 'set', value: '0 */8 * * *' },
        ],
      });
      expect(result).toMatchObject({ status: 409, saved: false });
      expect(fs.readFileSync(configPath, 'utf8')).toBe(raw);
    });

    test('reports validation failures as a path and env key with a fixed, value-free message', async () => {
      fixture();
      const raw = fs.readFileSync(configPath, 'utf8');
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(
        cronEdit(snapshot.revision, 'private-invalid-sentinel'),
      );
      expect(result.status).toBe(400);
      expect(result.saved).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      for (const error of result.errors) {
        expect(Object.keys(error).sort()).toEqual(['envKey', 'message', 'path']);
        expect(error.path).toEqual(expect.stringContaining('cron'));
        expect(error.envKey).toEqual(expect.stringContaining('CRON'));
        expect(error.message).toBe('Invalid configuration value');
      }
      expect(fs.readFileSync(configPath, 'utf8')).toBe(raw);
    });

    test('reports a revision that changed during validation with the stale-revision message', async () => {
      const credentialPath = path.join(directory, 'credential');
      fs.writeFileSync(credentialPath, 'private-value', { mode: 0o600 });
      fixture(
        `watcher:\n  local:\n    cron: "0 */6 * * *"\nregistry:\n  hub:\n    private:\n      login: reader\n      password:\n        _file: ${credentialPath}\n`,
      );
      const snapshot = await getWatcherEditSnapshot();
      const originalOpen = fs.promises.open;
      vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
        fs.appendFileSync(configPath, '# external edit\n');
        return originalOpen(...args);
      });
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      expect(result.status).toBe(409);
      expect(result.errors).toEqual(refusalErrors('Configuration changed; reload the editor'));
    });
  });

  describe('saved results', () => {
    test('writes the edit, keeps the owner-only mode and leaves no temporary file behind', async () => {
      fixture(
        '# keep\nwatcher:\n  local:\n    cron: "0 */6 * * *" # schedule\nunknown_key: kept\n',
      );
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      expect(result.saved).toBe(true);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(
        '# keep\nwatcher:\n  local:\n    cron: "0 */8 * * *" # schedule\nunknown_key: kept\n',
      );
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(directory)).toEqual(['drydock.yml']);
    });

    test('reports an incomplete reload with the exact error and an unapplied reload block', async () => {
      fixture();
      mockReload.mockResolvedValueOnce({ applied: false, errors: ['private-sentinel'] });
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      const errors = refusalErrors('Configuration saved but runtime reload was incomplete');
      expect(result).toMatchObject({ status: 200, saved: true, applied: false, errors });
      expect(result.reload).toEqual({ applied: false, errors, orphanedRules: undefined });
    });

    test('reports a clean reload with no errors and the reconcile counts', async () => {
      fixture();
      mockReload.mockResolvedValueOnce({
        applied: true,
        errors: [],
        orphanedRules: ['rule'],
        reconcile: {
          added: [1],
          changed: [1, 2],
          removed: [1, 2, 3],
          unchanged: [1, 2, 3, 4],
          errors: [],
        },
      });
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      expect(result.applied).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.reload).toEqual({
        applied: true,
        errors: [],
        reconcile: { added: 1, changed: 2, removed: 3, unchanged: 4, errors: 0 },
        orphanedRules: ['rule'],
      });
    });

    test('reports a reconcile error as unapplied and keeps the reload block', async () => {
      fixture();
      mockReload.mockResolvedValueOnce({
        applied: true,
        errors: [],
        orphanedRules: [],
        reconcile: { added: [], changed: [], removed: [], unchanged: [], errors: ['x'] },
      });
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      const errors = refusalErrors('Configuration saved but runtime reload was incomplete');
      expect(result.applied).toBe(false);
      expect(result.reload).toEqual({
        applied: false,
        errors,
        reconcile: { added: 0, changed: 0, removed: 0, unchanged: 0, errors: 1 },
        orphanedRules: [],
      });
    });

    test('reports a thrown reload as saved but unapplied with the exact error and reload block', async () => {
      fixture();
      mockReload.mockRejectedValueOnce(new Error('private-sentinel'));
      const snapshot = await getWatcherEditSnapshot();
      const result = await writeWatcherEdits(cronEdit(snapshot.revision, '0 */8 * * *'));
      const errors = refusalErrors('Configuration saved but runtime reload failed');
      expect(result).toMatchObject({ status: 200, saved: true, applied: false, errors });
      expect(result.reload).toEqual({ applied: false, errors });
    });
  });

  describe('unexpected failures', () => {
    const request = { revision: REVISION, changes: [{ path: CRON_PATH, operation: 'remove' }] };

    function nonUtf8Fixture() {
      fixture();
      fs.writeFileSync(configPath, Buffer.from([0xff, 0xfe, 0x0a]));
    }

    test.each([
      ['watcher', writeWatcherEdits, 'Unable to save watcher configuration'],
      [
        'notification policy',
        writeNotificationTriggerEdits,
        'Unable to save notification policy configuration',
      ],
      ['action policy', writeActionEdits, 'Unable to save action policy configuration'],
    ])(
      'reports a 500 naming the %s editor and nothing about the cause',
      async (_name, write, message) => {
        nonUtf8Fixture();
        const result = await write(request);
        expect(result).toEqual({
          status: 500,
          saved: false,
          applied: false,
          revision: undefined,
          changedKeys: [],
          restartRequired: [],
          errors: refusalErrors(message),
        });
      },
    );

    test.each([
      [
        'notification policy',
        writeNotificationTriggerEdits,
        'Invalid notification policy edit request',
      ],
      ['action policy', writeActionEdits, 'Invalid action policy edit request'],
    ])('names the %s editor in a malformed request', async (_name, write, message) => {
      expect((await write(null)).errors).toEqual(refusalErrors(message));
    });
  });
});
