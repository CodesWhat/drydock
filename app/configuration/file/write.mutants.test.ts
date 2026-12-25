import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configFileSources, ddEnvVars } from '../index.js';
import { resetConfigFileLayer, setConfigFileLayer } from './layer.js';
import type { ConfigurationReloadResult } from './reload.js';

const mockReloadConfiguration = vi.hoisted(() => vi.fn());
vi.mock('./reload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reload.js')>();
  return { ...actual, reloadConfiguration: mockReloadConfiguration };
});

const { writeConfigurationSection } = await import('./write.js');

function defaultReloadResult(): ConfigurationReloadResult {
  return {
    applied: true,
    errors: [],
    diff: { changed: [], reload: [], restart: [] },
    reconcile: { added: [], changed: [], removed: [], unchanged: [], errors: [] },
    orphanedRules: [],
  };
}

describe('writeConfigurationSection survivors', () => {
  let ddEnvVarsSnapshot: Record<string, string | undefined>;
  let configFileSourcesSnapshot: Record<string, string>;
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mockReloadConfiguration.mockResolvedValue(defaultReloadResult());
    ddEnvVarsSnapshot = { ...ddEnvVars };
    configFileSourcesSnapshot = { ...configFileSources };
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-config-write-mutants-'));
    configPath = path.join(tempDir, 'drydock.yml');
  });

  afterEach(() => {
    for (const key of Object.keys(ddEnvVars)) delete ddEnvVars[key];
    Object.assign(ddEnvVars, ddEnvVarsSnapshot);
    for (const key of Object.keys(configFileSources)) delete configFileSources[key];
    Object.assign(configFileSources, configFileSourcesSnapshot);
    fs.rmSync(tempDir, { recursive: true, force: true });
    resetConfigFileLayer();
  });

  function writeFixture(content: string): void {
    fs.writeFileSync(configPath, content, 'utf-8');
    fs.chmodSync(configPath, 0o600);
    setConfigFileLayer({}, new Set(), { path: configPath, modifiedAt: new Date().toISOString() });
  }

  test('a file with a duplicate key is refused without touching it', async () => {
    const original = 'log:\n  level: info\nlog:\n  level: debug\n';
    writeFixture(original);

    await expect(writeConfigurationSection('prometheus', { enabled: true })).rejects.toThrow(
      'Document with errors cannot be stringified',
    );

    expect(fs.readFileSync(configPath, 'utf-8')).toBe(original);
  });

  test.each([
    ['one byte over the limit', 1, 'invalid'],
    ['exactly at the limit', 0, 'written'],
  ])('a section that makes the file %s is %s', async (_label, extra, kind) => {
    const section = 'prometheus:\n  enabled: true\n';
    // Two bytes per character, so the limit has to count bytes.
    const room = 1024 * 1024 - '# \n'.length - section.length + extra;
    const original = `# ${'x'.repeat(room % 2)}${'é'.repeat(Math.floor(room / 2))}\nprometheus: {}\n`;
    writeFixture(original);

    const outcome = await writeConfigurationSection('prometheus', { enabled: true });

    expect(outcome.kind).toBe(kind);
    if (kind === 'invalid') {
      expect(outcome).toMatchObject({
        errors: [
          {
            path: 'document',
            envKey: 'DD_CONFIG_FILE',
            message: 'The configuration file would be larger than 1 MiB',
          },
        ],
      });
      expect(fs.readFileSync(configPath, 'utf-8')).toBe(original);
      expect(mockReloadConfiguration).not.toHaveBeenCalled();
    } else {
      expect(fs.statSync(configPath).size).toBe(1024 * 1024);
    }
  });

  test('a YAML merge key is read as a literal key and refused like the loader does', async () => {
    const original = "watcher:\n  local:\n    <<:\n      cron: '0 1 * * *'\n";
    writeFixture(original);

    const outcome = await writeConfigurationSection('prometheus', { enabled: true });

    expect(outcome).toEqual({
      kind: 'invalid',
      section: 'prometheus',
      errors: [
        {
          path: 'document',
          envKey: 'DD_CONFIG_FILE',
          message:
            'watcher.local.<<: key "<<" must match ^[A-Za-z0-9_]+$ (no punctuation, since no DD_ variable can contain one)',
        },
      ],
    });
    expect(fs.readFileSync(configPath, 'utf-8')).toBe(original);
  });

  test('env-sourced and changed keys in other sections neither block the write nor count as changed', async () => {
    writeFixture('log:\n  level: debug\n  format: json\n');
    ddEnvVars.DD_LOG_LEVEL = 'debug';
    configFileSources.DD_LOG_LEVEL = 'env';
    ddEnvVars.DD_LOG_FORMAT = 'text';
    configFileSources.DD_LOG_FORMAT = 'file';

    const outcome = await writeConfigurationSection('prometheus', { enabled: true });

    expect(outcome).toMatchObject({
      kind: 'written',
      section: 'prometheus',
      changedKeys: ['DD_PROMETHEUS_ENABLED'],
    });
  });
});
