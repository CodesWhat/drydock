import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfigFile } from './loader.js';

// Pins the full writable-file refusal text that Stryker flagged as unverified.

describe('loadConfigFile writable file refusal', () => {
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
