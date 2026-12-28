import fs from 'node:fs';
import { open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfigFile } from './loader.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), stat: vi.fn(actual.stat) };
});

afterEach(() => {
  vi.clearAllMocks();
});

test('checks both default names under /config without an override', async () => {
  const absent = Object.assign(new Error('absent'), { code: 'ENOENT' });
  vi.mocked(stat).mockRejectedValueOnce(absent).mockRejectedValueOnce(absent);
  await expect(loadConfigFile({})).resolves.toEqual({});
  expect(vi.mocked(stat).mock.calls.map(([name]) => name)).toEqual([
    '/config/drydock.yml',
    '/config/drydock.yaml',
  ]);
});

describe('loadConfigFile writable file refusal', () => {
  test('reports the padded mode from the opened file and closes it on refusal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-mode-'));
    const file = path.join(dir, 'drydock.yml');
    const handle = await fs.promises.open(file, 'w+', 0o600);
    try {
      await handle.chmod(0o022);
      vi.mocked(open).mockResolvedValueOnce(handle);
      await expect(loadConfigFile({ DD_CONFIG_FILE: file })).rejects.toThrow('mode 0022');
      expect(handle.fd).toBe(-1);
    } finally {
      await handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('explains the risk and the chmod fix in one message', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-config-writable-msg-'));
    try {
      const filePath = path.join(tempDir, 'drydock.yml');
      fs.writeFileSync(filePath, 'server:\n  port: 3000\n', 'utf-8');
      fs.chmodSync(filePath, 0o666);

      const error = await loadConfigFile({ DD_CONFIG_FILE: filePath }).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('is group- or world-writable (mode 0666). ');
      expect((error as Error).message).toContain(
        'Any local process in that group, or any local process at all, could rewrite it between two starts. Restrict permissions with: chmod 600 "',
      );
      expect((error as Error).message).toMatch(/chmod 600 "[^"]+drydock\.yml"$/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
