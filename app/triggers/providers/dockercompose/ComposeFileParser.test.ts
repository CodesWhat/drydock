import fs from 'node:fs/promises';
import yaml from 'yaml';
import ComposeFileParser, {
  getComposeServiceImageFromText,
  restoreComposeServiceImagesInText,
  updateComposeServiceImageInText,
} from './ComposeFileParser.js';

describe('restoring compose image edits', () => {
  const original = 'services:\n  web:\n    restart: always\n';
  const written = updateComposeServiceImageInText(original, 'web', 'nginx:2');

  test('removes an inserted image override while keeping new settings', () => {
    const current = written.replace('restart: always', 'restart: unless-stopped');
    expect(restoreComposeServiceImagesInText(original, written, current, new Set())).toEqual({
      text: original.replace('restart: always', 'restart: unless-stopped'),
      conflicts: [],
    });
  });

  test('keeps an inserted override that the operator has changed', () => {
    const current = written.replace('image: nginx:2', 'image: nginx:2 # operator override');
    expect(restoreComposeServiceImagesInText(original, written, current, new Set())).toEqual({
      text: current,
      conflicts: [expect.stringContaining('Cannot remove inserted image for compose service web')],
    });
  });

  test('undoes changes it still owns when another service image was edited', () => {
    const before =
      'services:\n  web:\n    image: "nginx:1"\n  db:\n    image: redis:7\n  worker:\n    image: worker:1\n';
    const updated = before.replace('nginx:1', 'nginx:2').replace('redis:7', 'redis:8');
    const current = updated.replace('redis:8', 'redis:custom').replace('worker:1', 'worker:2');
    expect(restoreComposeServiceImagesInText(before, updated, current, new Set())).toEqual({
      text: current.replace('nginx:2', 'nginx:1'),
      conflicts: [expect.stringContaining('Cannot restore image for compose service db')],
    });
  });

  test('leaves a file alone when its images were already restored', () => {
    expect(restoreComposeServiceImagesInText(original, written, original, new Set())).toEqual({
      text: original,
      conflicts: [],
    });
  });

  test('does not recreate services removed by the operator', () => {
    const current = 'services:\n  other:\n';
    expect(restoreComposeServiceImagesInText(original, written, current, new Set())).toEqual({
      text: current,
      conflicts: [],
    });
  });

  test('restores an inserted image at end of file without removing a comment added elsewhere', () => {
    const before = 'services:\n  web:';
    const updated = updateComposeServiceImageInText(before, 'web', 'nginx:2');
    expect(
      restoreComposeServiceImagesInText(before, updated, `# operator\n${updated}`, new Set()),
    ).toEqual({
      text: '# operator\nservices:\n  web:\n',
      conflicts: [],
    });
  });

  test.each(['image:', '? image', 'image: !reset nginx:2'])(
    'reports an operator changing the image entry to %s',
    (entry) => {
      const before = 'services:\n  web:\n    image: nginx:1\n';
      const updated = updateComposeServiceImageInText(before, 'web', 'nginx:2');
      const current = `services:\n  web:\n    ${entry}\n`;
      expect(restoreComposeServiceImagesInText(before, updated, current, new Set())).toEqual({
        text: current,
        conflicts: [expect.stringContaining('Cannot restore image for compose service web')],
      });
    },
  );

  test('reports an operator removing the services section', () => {
    const before = 'services:\n  web:\n    image: nginx:1\n';
    const updated = updateComposeServiceImageInText(before, 'web', 'nginx:2');
    expect(
      restoreComposeServiceImagesInText(before, updated, 'name: renamed\n', new Set()),
    ).toEqual({
      text: 'name: renamed\n',
      conflicts: [expect.stringContaining('Cannot restore image for compose service web')],
    });
  });
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
    },
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    stat: vi.fn().mockResolvedValue({ mtimeMs: Date.now() }),
  };
});

describe('getComposeServiceImageFromText', () => {
  const compose = [
    'services:',
    '  web:',
    '    image: "nginx:1.0.0"',
    '  built:',
    '    build: .',
    '  bare:',
    '  numeric:',
    '    image: 123',
    '',
  ].join('\n');

  test('returns the literal image of a service', () => {
    expect(getComposeServiceImageFromText(compose, 'web')).toBe('nginx:1.0.0');
  });

  test.each(['missing', 'built', 'bare', 'numeric'])(
    'returns undefined for service %s',
    (serviceName) => {
      expect(getComposeServiceImageFromText(compose, serviceName)).toBeUndefined();
    },
  );

  test('returns undefined when there is no services map', () => {
    expect(getComposeServiceImageFromText('name: demo\n', 'web')).toBeUndefined();
  });
});

describe('ComposeFileParser', () => {
  test('constructor should throw when resolveComposeFilePath is not provided', () => {
    expect(() => new ComposeFileParser({} as any)).toThrow(
      'ComposeFileParser requires dependency "resolveComposeFilePath"',
    );
  });

  test('getComposeFileAsObject should reuse cached parse when file mtime is unchanged', async () => {
    const composeFilePath = '/opt/drydock/test/compose.yml';
    const composeText = ['services:', '  nginx:', '    image: nginx:1.0.0', ''].join('\n');
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getDefaultComposeFilePath: () => composeFilePath,
      getLog: () => ({ error: vi.fn() }),
    });

    fs.readFile.mockResolvedValue(Buffer.from(composeText));
    fs.stat.mockResolvedValue({
      mtimeMs: 1700000000000,
    } as any);

    const parseSpy = vi.spyOn(yaml, 'parse');

    const first = await parser.getComposeFileAsObject(composeFilePath);
    const second = await parser.getComposeFileAsObject(composeFilePath);

    expect(first).toEqual(second);
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  test('getCachedComposeDocument should reuse cached parse when mtime is unchanged', () => {
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getDefaultComposeFilePath: () => '/opt/drydock/test/compose.yml',
      getLog: () => ({ error: vi.fn() }),
    });
    const composeFilePath = '/opt/drydock/test/compose.yml';
    const parseDocumentSpy = vi.spyOn(yaml, 'parseDocument');

    const first = parser.getCachedComposeDocument(
      composeFilePath,
      1700000000000,
      ['services:', '  nginx:', '    image: nginx:1.0.0', ''].join('\n'),
    );
    const second = parser.getCachedComposeDocument(
      composeFilePath,
      1700000000000,
      ['services:', '  nginx:', '    image: nginx:2.0.0', ''].join('\n'),
    );

    expect(second).toBe(first);
    expect(parseDocumentSpy).toHaveBeenCalledTimes(1);
  });

  test('updateComposeServiceImageInText should preserve comments while updating target service image', () => {
    const compose = [
      'services:',
      '  nginx:',
      '    # pinned for compatibility',
      '    image: nginx:1.1.0 # current',
      '  redis:',
      '    image: redis:7.0.0',
      '',
    ].join('\n');

    const updated = updateComposeServiceImageInText(compose, 'nginx', 'nginx:1.2.0');

    expect(updated).toContain('    # pinned for compatibility');
    expect(updated).toContain('    image: nginx:1.2.0 # current');
    expect(updated).toContain('    image: redis:7.0.0');
  });

  test('updateComposeServiceImageInText should insert a missing image using the indentation the file already uses', () => {
    const fourSpaces = 'services:\n    svc-a:\n        tty: false\nvolumes: {}\n';
    const updated = updateComposeServiceImageInText(fourSpaces, 'svc-a', 'nginx:2');
    expect(updated).toBe(
      'services:\n    svc-a:\n        image: nginx:2\n        tty: false\nvolumes: {}\n',
    );
    expect(yaml.parse(updated).services['svc-a'].image).toBe('nginx:2');
  });

  test('updateComposeServiceImageInText should reuse the services step for an empty service entry', () => {
    const fourSpaces = 'services:\n    svc-a:\n    svc-b:\n        image: x:1\n';
    const updated = updateComposeServiceImageInText(fourSpaces, 'svc-a', 'nginx:2');
    expect(yaml.parse(updated).services['svc-a'].image).toBe('nginx:2');
    expect(updated).toContain('\n    svc-a:\n        image: nginx:2\n');

    const twoSpaces = 'services:\n  svc-a:\n';
    expect(updateComposeServiceImageInText(twoSpaces, 'svc-a', 'nginx:2')).toBe(
      'services:\n  svc-a:\n    image: nginx:2\n',
    );
  });

  test('updateComposeServiceImageInText should patch a single-quoted image value in place', () => {
    const compose = ['services:', '  app:', "    image: 'myapp:1.0.0'", ''].join('\n');

    const updated = updateComposeServiceImageInText(compose, 'app', 'myapp:2.0.0');

    expect(updated).toContain("image: 'myapp:2.0.0'");
  });

  test('updateComposeServiceImageInText should patch a double-quoted image value in place', () => {
    const compose = ['services:', '  app:', '    image: "myapp:1.0.0"', ''].join('\n');

    const updated = updateComposeServiceImageInText(compose, 'app', 'myapp:2.0.0');

    expect(updated).toContain('image: "myapp:2.0.0"');
  });

  test('setComposeCacheMaxEntries should evict oldest entries when lowering the limit', () => {
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      composeCacheMaxEntries: 10,
    });

    const composeText = ['services:', '  a:', '    image: a:1', ''].join('\n');
    for (let i = 0; i < 5; i++) {
      parser.getCachedComposeDocument(`/file${i}.yml`, 1000 + i, composeText);
    }
    expect(parser._composeDocumentCache.size).toBe(5);

    parser._composeObjectCache.set('/a.yml', { mtimeMs: 1, compose: {} });
    parser._composeObjectCache.set('/b.yml', { mtimeMs: 2, compose: {} });
    parser._composeObjectCache.set('/c.yml', { mtimeMs: 3, compose: {} });
    expect(parser._composeObjectCache.size).toBe(3);

    parser.setComposeCacheMaxEntries(2);

    expect(parser._composeObjectCache.size).toBe(2);
    expect(parser._composeDocumentCache.size).toBe(2);
  });

  test('getComposeFileAsObject should log and rethrow when parsing fails', async () => {
    const errorSpy = vi.fn();
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getDefaultComposeFilePath: () => '/opt/drydock/test/compose.yml',
      getLog: () => ({ error: errorSpy }),
    });

    fs.stat.mockRejectedValue(new Error('file not found'));

    await expect(parser.getComposeFileAsObject('/opt/drydock/test/compose.yml')).rejects.toThrow(
      'file not found',
    );

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error when parsing the docker-compose yaml file'),
    );
  });

  test('setComposeCacheEntry should evict oldest entries when cache exceeds max', () => {
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      composeCacheMaxEntries: 2,
    });

    const cache = parser._composeObjectCache;
    parser.setComposeCacheEntry(cache, '/a.yml', { mtimeMs: 1, compose: {} });
    parser.setComposeCacheEntry(cache, '/b.yml', { mtimeMs: 2, compose: {} });
    parser.setComposeCacheEntry(cache, '/c.yml', { mtimeMs: 3, compose: {} });

    expect(cache.size).toBe(2);
    expect(cache.has('/a.yml')).toBe(false);
    expect(cache.has('/b.yml')).toBe(true);
    expect(cache.has('/c.yml')).toBe(true);
  });

  test('constructor should use fallback defaults when getDefaultComposeFilePath and getLog are omitted', () => {
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
    });

    expect(parser.getDefaultComposeFilePath()).toBeNull();
    expect(parser.getLog()).toBeUndefined();
  });

  test('getComposeFileAsObject should fall back to default compose file path when no file is provided', async () => {
    const composeFilePath = '/opt/drydock/default.yml';
    const composeText = ['services:', '  app:', '    image: app:1.0.0', ''].join('\n');
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getDefaultComposeFilePath: () => composeFilePath,
      getLog: () => ({ error: vi.fn() }),
    });

    fs.readFile.mockResolvedValue(Buffer.from(composeText));
    fs.stat.mockResolvedValue({ mtimeMs: 1700000000000 } as any);

    const result = await parser.getComposeFileAsObject();

    expect(result).toEqual({
      services: { app: { image: 'app:1.0.0' } },
    });
  });

  test('invalidateComposeCaches should clear both caches for a given path', () => {
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
    });

    const composeText = ['services:', '  a:', '    image: a:1', ''].join('\n');
    parser.getCachedComposeDocument('/file.yml', 1000, composeText);
    parser._composeObjectCache.set('/file.yml', { mtimeMs: 1, compose: {} });

    expect(parser._composeDocumentCache.size).toBe(1);
    expect(parser._composeObjectCache.size).toBe(1);

    parser.invalidateComposeCaches('/file.yml');

    expect(parser._composeDocumentCache.size).toBe(0);
    expect(parser._composeObjectCache.size).toBe(0);
  });

  test('getComposeFile should log and rethrow when readFile throws synchronously', () => {
    const errorSpy = vi.fn();
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getLog: () => ({ error: errorSpy }),
    });

    fs.readFile.mockImplementation(() => {
      throw new Error('sync read failure');
    });

    expect(() => parser.getComposeFile('/bad.yml')).toThrow('sync read failure');

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error when reading the docker-compose yaml file'),
    );
  });

  test('getComposeFile should stringify non-Error synchronous read failures', () => {
    const errorSpy = vi.fn();
    const parser = new ComposeFileParser({
      resolveComposeFilePath: (filePath) => filePath,
      getLog: () => ({ error: errorSpy }),
    });

    fs.readFile.mockImplementation(() => {
      throw 42;
    });

    expect(() => parser.getComposeFile('/bad.yml')).toThrow();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error when reading the docker-compose yaml file /bad.yml (42)'),
    );
  });
});
