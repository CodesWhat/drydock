import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { runConfigCommandIfRequested } from './config-cli.js';

function createIoCollector() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (message: string) => out.push(message),
      err: (message: string) => err.push(message),
    },
    out,
    err,
  };
}

const tempDirsToCleanup: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirsToCleanup.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirsToCleanup) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('config validate help text', () => {
  test('--help prints the exact usage block', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'validate', '--help'], {
      io: collector.io,
    });
    expect(result).toBe(0);
    expect(collector.out).toStrictEqual([
      'Usage: node dist/index.js config validate [--file <path>]',
      '',
      'Loads and validates a drydock.yml against every component schema, without',
      'starting anything (no Docker socket, store, or network required).',
      '',
      'Options:',
      '  --file <path>   Validate a specific file instead of the discovered one',
      '  --help          Show this help',
    ]);
  });
});

describe('config validate secret placeholders', () => {
  test('a base key set next to its __FILE marker keeps its own value', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'validate'], {
      io: collector.io,
      env: { DD_SERVER_PORT: '4000', DD_SERVER_PORT__FILE: '/run/secrets/port' },
    });
    expect(collector.err).toStrictEqual([]);
    expect(result).toBe(0);
  });
});

describe('config export argument parsing', () => {
  test('-h prints usage and exits 0', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export', '-h'], {
      io: collector.io,
    });
    expect(result).toBe(0);
    expect(collector.err).toStrictEqual([]);
    expect(collector.out[0]).toBe('Usage: node dist/index.js config export [--out <path>]');
  });

  test('--help prints the exact usage block', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export', '--help'], {
      io: collector.io,
    });
    expect(result).toBe(0);
    expect(collector.out).toStrictEqual([
      'Usage: node dist/index.js config export [--out <path>]',
      '',
      'Writes the current DD_* environment as a drydock.yml. Secret values are',
      'replaced with a "_file" stub — never inlined — for the operator to point at',
      'a real secret file. Prints to stdout unless --out is given.',
      '',
      'Options:',
      '  --out <path>    Write to a file instead of stdout',
      '  --help          Show this help',
    ]);
  });

  test('an --out value starting with a dash is rejected', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export', '--out', '-x'], {
      io: collector.io,
      env: {},
    });
    expect(result).toBe(2);
    expect(collector.err[0]).toBe('Error: --out requires a path value');
  });

  test('an --out value that merely ends with a dash is accepted', async () => {
    const tempDir = makeTempDir('drydock-export-dash-');
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export', '--out', 'out-'], {
      io: collector.io,
      cwd: tempDir,
      env: { DD_SERVER_PORT: '3000' },
    });
    expect(result).toBe(0);
    expect(fs.readFileSync(path.join(tempDir, 'out-'), 'utf-8')).toBe('server:\n  port: "3000"\n');
  });
});

describe('config export document building', () => {
  test('ignores non-DD_ keys and DD_ keys with an undefined value', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export'], {
      io: collector.io,
      env: { PATH: '/usr/bin', HOME: '/root', DD_GONE: undefined, DD_SERVER_PORT: '3000' },
    });
    expect(result).toBe(0);
    expect(collector.err).toStrictEqual([]);
    expect(collector.out).toStrictEqual(['server:\n  port: "3000"\n']);
  });

  test('keys are exported in sorted order regardless of env order', async () => {
    const collector = createIoCollector();
    await runConfigCommandIfRequested(['config', 'export'], {
      io: collector.io,
      env: { DD_ZED_NAME: 'z', DD_ALPHA_NAME: 'a', DD_MID_NAME: 'm' },
    });
    expect(collector.out).toStrictEqual(['alpha:\n  name: a\nmid:\n  name: m\nzed:\n  name: z\n']);
  });

  test('a DD_ key with an undefined value alone exports an empty document', async () => {
    const collector = createIoCollector();
    await runConfigCommandIfRequested(['config', 'export'], {
      io: collector.io,
      env: { DD_GONE: undefined },
    });
    expect(collector.err).toStrictEqual([]);
    expect(collector.out).toStrictEqual(['{}\n']);
  });

  test('a __FILE marker nests under its base key, not under a "file" segment', async () => {
    const collector = createIoCollector();
    await runConfigCommandIfRequested(['config', 'export'], {
      io: collector.io,
      env: { DD_SERVER_PORT__FILE: '/run/secrets/port' },
    });
    expect(collector.out).toStrictEqual(['server:\n  port:\n    _file: /run/secrets/port\n']);
  });

  test('a lowercase __file marker is recognised through its upper-cased suffix', async () => {
    const collector = createIoCollector();
    await runConfigCommandIfRequested(['config', 'export'], {
      io: collector.io,
      env: { DD_SERVER_PORT__file: '/run/secrets/port' },
    });
    expect(collector.out).toStrictEqual(['server:\n  port:\n    _file: /run/secrets/port\n']);
  });
});

describe('config export --out failures', () => {
  test('names the resolved absolute path and the --out label', async () => {
    const tempDir = makeTempDir('drydock-export-failpath-');
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(
      ['config', 'export', '--out', path.join('missing-dir', 'drydock.yml')],
      { io: collector.io, cwd: tempDir, env: { DD_SERVER_PORT: '3000' } },
    );
    expect(result).toBe(1);
    expect(collector.err).toHaveLength(1);
    expect(collector.err[0].startsWith(`Error: failed to write "${tempDir}`)).toBe(true);
    expect(collector.err[0]).toContain(path.join(tempDir, 'missing-dir', 'drydock.yml'));
  });

  test('a null byte in the path reports the --out label', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'export', '--out', 'bad\0name'], {
      io: collector.io,
      env: {},
    });
    expect(result).toBe(1);
    expect(collector.err).toStrictEqual([
      'Error: failed to write "bad\0name": --out path contains invalid null byte',
    ]);
  });

  test('a whitespace-only path reports the --out label', async () => {
    const collector = createIoCollector();
    await runConfigCommandIfRequested(['config', 'export', '--out', '   '], {
      io: collector.io,
      env: {},
    });
    expect(collector.err).toStrictEqual([
      'Error: failed to write "   ": --out path cannot be empty',
    ]);
  });
});

describe('config subcommand help', () => {
  test('an unknown subcommand prints the exact help block', async () => {
    const collector = createIoCollector();
    const result = await runConfigCommandIfRequested(['config', 'frobnicate'], {
      io: collector.io,
    });
    expect(result).toBe(1);
    expect(collector.err).toStrictEqual(['Unknown config subcommand: "frobnicate"']);
    expect(collector.out).toStrictEqual([
      'Usage: node dist/index.js config <migrate|validate|export> [options]',
      '',
      'Run "node dist/index.js config <subcommand> --help" for subcommand-specific options.',
    ]);
  });
});
