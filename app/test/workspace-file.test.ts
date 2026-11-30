import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWorkspaceFile, resolveWorkspaceFile } from './workspace-file.js';

describe('workspace file helpers', () => {
  let root: string;
  let fromUrl: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-workspace-file-'));
    const nested = path.join(root, 'app', '.stryker-tmp', 'sandbox', 'api');
    fs.mkdirSync(nested, { recursive: true });
    fromUrl = pathToFileURL(path.join(nested, 'some.test.ts')).href;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('walks up from the calling test to the first ancestor holding the file', () => {
    fs.mkdirSync(path.join(root, 'ui'));
    fs.writeFileSync(path.join(root, 'ui', 'index.ts'), 'export {};\n');

    expect(resolveWorkspaceFile(fromUrl, 'ui/index.ts')).toBe(path.join(root, 'ui', 'index.ts'));
    expect(readWorkspaceFile(fromUrl, 'ui/index.ts')).toBe('export {};\n');
  });

  test('prefers the nearest ancestor when several hold the file', () => {
    fs.writeFileSync(path.join(root, 'Dockerfile'), 'root');
    fs.writeFileSync(path.join(root, 'app', 'Dockerfile'), 'app');

    expect(readWorkspaceFile(fromUrl, 'Dockerfile')).toBe('app');
  });

  test('throws naming the missing file when no ancestor holds it', () => {
    const missing = 'drydock-no-such-file-anywhere.txt';

    expect(() => resolveWorkspaceFile(fromUrl, missing)).toThrow(
      /Workspace file not found above .*drydock-no-such-file-anywhere\.txt/u,
    );
  });
});
