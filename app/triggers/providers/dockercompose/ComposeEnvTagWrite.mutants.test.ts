import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, writeComposeEnvFileAtomic } from './ComposeEnvTagWrite.js';

const BASE_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../.stryker-tmp/compose-env-tag-write-mutants',
);

describe('writeComposeEnvFileAtomic refusal wording', () => {
  test('words the drift refusal', async () => {
    const directory = path.join(BASE_DIRECTORY, `case-${process.pid}`);
    await fs.mkdir(directory, { recursive: true });
    const envFile = path.join(directory, '.env');
    await fs.writeFile(envFile, 'TAG=1.0.0\n');

    await expect(
      writeComposeEnvFileAtomic(envFile, 'TAG=1.1.0\n', sha256Hex('TAG=0.9.0\n'), {
        warn: vi.fn(),
        debug: vi.fn(),
      }),
    ).rejects.toMatchObject({
      code: 'env-file-drifted',
      message: `The env file ${envFile} changed while the update was being staged, so it was not modified.`,
    });
  });
});
