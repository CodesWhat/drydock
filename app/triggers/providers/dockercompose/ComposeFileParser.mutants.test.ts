import fs from 'node:fs/promises';
import yaml from 'yaml';
import ComposeFileParser, {
  COMPOSE_CACHE_MAX_ENTRIES,
  updateComposeServiceImageInText,
  updateComposeServiceImagesInText,
} from './ComposeFileParser.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: {
      ...actual.default,
      readFile: vi.fn().mockResolvedValue(Buffer.from('')),
      stat: vi.fn().mockResolvedValue({ mtimeMs: 1 }),
    },
  };
});

const composeText = ['services:', '  a:', '    image: a:1', ''].join('\n');

function createParser(options: Record<string, unknown> = {}) {
  return new ComposeFileParser({
    resolveComposeFilePath: (filePath: string) => filePath,
    ...options,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.readFile).mockReset();
  vi.mocked(fs.stat).mockReset();
});

describe('updateComposeServiceImageInText image quoting', () => {
  test('a plain scalar that happens to end with a quote character stays unquoted', () => {
    const single = "services:\n  app:\n    image: foo:1'\n";
    expect(updateComposeServiceImageInText(single, 'app', 'bar:2')).toBe(
      'services:\n  app:\n    image: bar:2\n',
    );
    const double = 'services:\n  app:\n    image: foo:1"\n';
    expect(updateComposeServiceImageInText(double, 'app', 'bar:2')).toBe(
      'services:\n  app:\n    image: bar:2\n',
    );
  });

  test('a single-quoted value doubles quote characters in the new image', () => {
    const single = "services:\n  app:\n    image: 'foo:1'\n";
    expect(updateComposeServiceImageInText(single, 'app', "it's:2")).toBe(
      "services:\n  app:\n    image: 'it''s:2'\n",
    );
  });

  test('a double-quoted value is re-encoded as JSON', () => {
    const double = 'services:\n  app:\n    image: "foo:1" # keep\n';
    expect(updateComposeServiceImageInText(double, 'app', 'bar:2')).toBe(
      'services:\n  app:\n    image: "bar:2" # keep\n',
    );
  });

  test('a tagged quoted value keeps its quotes', () => {
    const tagged = "services:\n  app:\n    image: !!str 'foo:1'\n";
    expect(updateComposeServiceImageInText(tagged, 'app', 'bar:2')).toBe(
      "services:\n  app:\n    image: !!str 'bar:2'\n",
    );
  });
});

describe('updateComposeServiceImageInText inserting a missing image', () => {
  test('uses the step between the services key and its entries for an indented document', () => {
    const indented = '  services:\n    svc-a:\n    svc-b:\n      image: x:1\n';
    expect(updateComposeServiceImageInText(indented, 'svc-a', 'nginx:2')).toBe(
      '  services:\n    svc-a:\n      image: nginx:2\n    svc-b:\n      image: x:1\n',
    );
  });

  test('copies the indentation of the keys the service already has, even when it differs from the step', () => {
    const uneven = 'services:\n  svc-a:\n      tty: false\n';
    expect(updateComposeServiceImageInText(uneven, 'svc-a', 'nginx:2')).toBe(
      'services:\n  svc-a:\n      image: nginx:2\n      tty: false\n',
    );
  });

  test('inserts after the key line using CRLF when the file uses CRLF', () => {
    const crlf = 'services:\r\n  svc-a:\r\n    tty: false\r\n';
    expect(updateComposeServiceImageInText(crlf, 'svc-a', 'nginx:2')).toBe(
      'services:\r\n  svc-a:\r\n    image: nginx:2\r\n    tty: false\r\n',
    );
  });

  test('appends with the file newline when the service key is on the last line', () => {
    expect(updateComposeServiceImageInText('services:\r\n  svc-a:', 'svc-a', 'nginx:2')).toBe(
      'services:\r\n  svc-a:\r\n    image: nginx:2',
    );
    expect(updateComposeServiceImageInText('services:\n  svc-a:', 'svc-a', 'nginx:2')).toBe(
      'services:\n  svc-a:\n    image: nginx:2',
    );
  });

  test('inserts into a block service whose document was parsed without source tokens', () => {
    const text = 'services:\n  svc-a:\n    tty: false\n';
    const doc = yaml.parseDocument(text);
    expect(updateComposeServiceImageInText(text, 'svc-a', 'nginx:2', doc as any)).toBe(
      'services:\n  svc-a:\n    image: nginx:2\n    tty: false\n',
    );
  });

  test('refuses to insert into a flow-style service', () => {
    expect(() =>
      updateComposeServiceImageInText('services:\n  svc-a: {}\n', 'svc-a', 'x:1'),
    ).toThrow('Unable to insert compose image for flow-style service svc-a without image key');
  });
});

describe('compose text updates reject malformed input', () => {
  const broken = 'services:\n  web:\n    image: a:1\n  bad: [unclosed\n';

  test('updateComposeServiceImageInText throws the YAML error instead of patching', () => {
    expect(() => updateComposeServiceImageInText(broken, 'web', 'a:2')).toThrow(/flow|bracket|\]/i);
  });

  test('updateComposeServiceImagesInText throws the YAML error instead of patching', () => {
    expect(() => updateComposeServiceImagesInText(broken, new Map([['web', 'a:2']]))).toThrow(
      /flow|bracket|\]/i,
    );
  });

  test('an empty update set returns the text untouched without parsing it', () => {
    expect(updateComposeServiceImagesInText(broken, new Map())).toBe(broken);
  });

  test('a missing services map or service is reported', () => {
    expect(() => updateComposeServiceImageInText('name: x\n', 'web', 'a:2')).toThrow(
      'Unable to locate services section in compose file',
    );
    expect(() => updateComposeServiceImageInText(composeText, 'nope', 'a:2')).toThrow(
      'Unable to locate compose service nope',
    );
    expect(() =>
      updateComposeServiceImageInText('services:\n  web: nginx\n', 'web', 'a:2'),
    ).toThrow('Unable to patch compose service web because it is not a map');
  });

  test('overlapping edits are refused instead of corrupting the file', () => {
    const text = 'services:\n  a:\n    image: a:1\n  b:\n    image: b:1\n';
    const doc = yaml.parseDocument(text, { keepSourceTokens: true });
    const services: any = doc.get('services', true);
    const imageNode = (name: string) =>
      services.items
        .find((pair: any) => pair.key?.value === name)
        .value.items.find((pair: any) => pair.key?.value === 'image').value;
    const first = imageNode('a');
    const second = imageNode('b');
    // Equal start offsets with different end offsets.
    first.range[0] = second.range[0];
    first.range[1] = second.range[0] + 1;

    expect(() =>
      updateComposeServiceImagesInText(
        text,
        new Map([
          ['a', 'a:2'],
          ['b', 'b:2'],
        ]),
        doc as any,
      ),
    ).toThrow('Unable to apply overlapping compose edits');
  });

  test('several services are patched in one pass', () => {
    const text = 'services:\n  a:\n    image: a:1\n  b:\n    image: b:1\n  c:\n    image: c:1\n';
    expect(
      updateComposeServiceImagesInText(
        text,
        new Map([
          ['a', 'a:2'],
          ['c', 'c:2'],
        ]),
      ),
    ).toBe('services:\n  a:\n    image: a:2\n  b:\n    image: b:1\n  c:\n    image: c:2\n');
  });
});

describe('ComposeFileParser construction', () => {
  test('rejects missing options with the dependency error', () => {
    expect(() => new ComposeFileParser(undefined as any)).toThrow(
      'ComposeFileParser requires dependency "resolveComposeFilePath"',
    );
    expect(() => new ComposeFileParser({ resolveComposeFilePath: 'nope' } as any)).toThrow(
      'ComposeFileParser requires dependency "resolveComposeFilePath"',
    );
  });

  test('defaults the cache limit when no limit is given', () => {
    const parser = createParser();
    expect(parser._composeCacheMaxEntries).toBe(COMPOSE_CACHE_MAX_ENTRIES);
    for (let i = 0; i < COMPOSE_CACHE_MAX_ENTRIES + 20; i += 1) {
      parser.getCachedComposeDocument(`/file${i}.yml`, 1, composeText);
    }
    expect(parser._composeDocumentCache.size).toBe(COMPOSE_CACHE_MAX_ENTRIES);
    expect(parser._composeDocumentCache.has('/file0.yml')).toBe(false);
    expect(parser._composeDocumentCache.has(`/file${COMPOSE_CACHE_MAX_ENTRIES + 19}.yml`)).toBe(
      true,
    );
  });

  test('uses a numeric cache limit from the options', () => {
    expect(createParser({ composeCacheMaxEntries: 7 })._composeCacheMaxEntries).toBe(7);
    expect(createParser({ composeCacheMaxEntries: 0 })._composeCacheMaxEntries).toBe(0);
  });
});

describe('ComposeFileParser cache limits', () => {
  test('a limit of one keeps the newest entry instead of clearing the cache', () => {
    const parser = createParser();
    parser.getCachedComposeDocument('/a.yml', 1, composeText);
    parser.getCachedComposeDocument('/b.yml', 1, composeText);
    parser._composeObjectCache.set('/a.yml', { mtimeMs: 1, compose: {} });
    parser._composeObjectCache.set('/b.yml', { mtimeMs: 1, compose: {} });

    parser.setComposeCacheMaxEntries(1);

    expect([...parser._composeDocumentCache.keys()]).toEqual(['/b.yml']);
    expect([...parser._composeObjectCache.keys()]).toEqual(['/b.yml']);
  });

  test('a limit below one empties both caches', () => {
    const parser = createParser();
    parser.getCachedComposeDocument('/a.yml', 1, composeText);
    parser._composeObjectCache.set('/a.yml', { mtimeMs: 1, compose: {} });

    parser.setComposeCacheMaxEntries(0);
    expect(parser._composeDocumentCache.size).toBe(0);
    expect(parser._composeObjectCache.size).toBe(0);

    parser.getCachedComposeDocument('/a.yml', 1, composeText);
    parser._composeObjectCache.set('/a.yml', { mtimeMs: 1, compose: {} });
    parser.setComposeCacheMaxEntries(-5);
    expect(parser._composeDocumentCache.size).toBe(0);
    expect(parser._composeObjectCache.size).toBe(0);
  });

  test('writing an entry with a limit of one stores it', () => {
    const parser = createParser({ composeCacheMaxEntries: 1 });
    const cache = parser._composeObjectCache;
    parser.setComposeCacheEntry(cache, '/a.yml', { mtimeMs: 1, compose: 'a' });
    expect([...cache.keys()]).toEqual(['/a.yml']);
    parser.setComposeCacheEntry(cache, '/b.yml', { mtimeMs: 1, compose: 'b' });
    expect([...cache.keys()]).toEqual(['/b.yml']);
  });

  test('writing an entry with a limit below one stores nothing', () => {
    const parser = createParser({ composeCacheMaxEntries: 0 });
    const cache = parser._composeObjectCache;
    cache.set('/old.yml', { mtimeMs: 1, compose: 'old' });
    parser.setComposeCacheEntry(cache, '/a.yml', { mtimeMs: 1, compose: 'a' });
    expect(cache.size).toBe(0);

    const negative = createParser({ composeCacheMaxEntries: -3 });
    negative.setComposeCacheEntry(negative._composeObjectCache, '/a.yml', {
      mtimeMs: 1,
      compose: 'a',
    });
    expect(negative._composeObjectCache.size).toBe(0);
  });

  test('rewriting an existing entry moves it to the newest position', () => {
    const parser = createParser({ composeCacheMaxEntries: 2 });
    const cache = parser._composeObjectCache;
    parser.setComposeCacheEntry(cache, '/a.yml', { mtimeMs: 1, compose: 'a' });
    parser.setComposeCacheEntry(cache, '/b.yml', { mtimeMs: 1, compose: 'b' });
    parser.setComposeCacheEntry(cache, '/a.yml', { mtimeMs: 1, compose: 'a2' });
    parser.setComposeCacheEntry(cache, '/c.yml', { mtimeMs: 1, compose: 'c' });
    expect([...cache.keys()]).toEqual(['/a.yml', '/c.yml']);
  });
});

describe('ComposeFileParser document cache', () => {
  test('reparses when the modification time changes', () => {
    const parser = createParser();
    const first = parser.getCachedComposeDocument('/a.yml', 1, composeText);
    const second = parser.getCachedComposeDocument('/a.yml', 2, composeText.replace('a:1', 'a:2'));
    expect(second).not.toBe(first);
    expect(second.toJS().services.a.image).toBe('a:2');
  });

  test('a cache hit refreshes the entry position', () => {
    const parser = createParser({ composeCacheMaxEntries: 2 });
    parser.getCachedComposeDocument('/a.yml', 1, composeText);
    parser.getCachedComposeDocument('/b.yml', 1, composeText);
    parser.getCachedComposeDocument('/a.yml', 1, composeText);
    parser.getCachedComposeDocument('/c.yml', 1, composeText);
    expect([...parser._composeDocumentCache.keys()]).toEqual(['/a.yml', '/c.yml']);
  });

  test('throws the YAML error for a malformed file and caches nothing', () => {
    const parser = createParser();
    expect(() => parser.getCachedComposeDocument('/bad.yml', 1, 'a: [unclosed\n')).toThrow();
    expect(parser._composeDocumentCache.size).toBe(0);
  });
});

describe('ComposeFileParser file reading', () => {
  test('getComposeFileAsObject reparses when the modification time changes', async () => {
    const parser = createParser({ getDefaultComposeFilePath: () => '/c.yml' });
    vi.mocked(fs.stat).mockResolvedValueOnce({ mtimeMs: 1 } as any);
    vi.mocked(fs.readFile).mockResolvedValueOnce(Buffer.from('services:\n  a:\n    image: a:1\n'));
    const first = await parser.getComposeFileAsObject();
    vi.mocked(fs.stat).mockResolvedValueOnce({ mtimeMs: 2 } as any);
    vi.mocked(fs.readFile).mockResolvedValueOnce(Buffer.from('services:\n  a:\n    image: a:2\n'));
    const second = await parser.getComposeFileAsObject();
    expect((first as any).services.a.image).toBe('a:1');
    expect((second as any).services.a.image).toBe('a:2');
  });

  test('getComposeFileAsObject reuses the parsed object and refreshes its position on a hit', async () => {
    const parser = createParser({ composeCacheMaxEntries: 2 });
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: 1 } as any);
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('a: 1\n'));
    await parser.getComposeFileAsObject('/a.yml');
    await parser.getComposeFileAsObject('/b.yml');
    await parser.getComposeFileAsObject('/a.yml');
    await parser.getComposeFileAsObject('/c.yml');
    expect([...parser._composeObjectCache.keys()]).toEqual(['/a.yml', '/c.yml']);
  });

  test('getComposeFileAsObject allows far more aliases than the YAML default', async () => {
    const lines = ['x: &a v', 'l:'];
    for (let i = 0; i < 200; i += 1) {
      lines.push('  - *a');
    }
    const parser = createParser();
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: 1 } as any);
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from(`${lines.join('\n')}\n`));
    const parsed = (await parser.getComposeFileAsObject('/aliases.yml')) as { l: string[] };
    expect(parsed.l).toHaveLength(200);
  });

  test('getComposeFileAsObject rethrows the original error when no logger is configured', async () => {
    const parser = createParser();
    vi.mocked(fs.stat).mockRejectedValue(new Error('stat failed'));
    await expect(parser.getComposeFileAsObject('/a.yml')).rejects.toThrow('stat failed');
  });

  test('getComposeFileAsObject rethrows the original error when the logger has no error method', async () => {
    const parser = createParser({ getLog: () => ({}) });
    vi.mocked(fs.stat).mockRejectedValue(new Error('stat failed'));
    await expect(parser.getComposeFileAsObject('/a.yml')).rejects.toThrow('stat failed');
  });

  test('getComposeFile reads the default compose file when no file is given', async () => {
    const resolve = vi.fn((filePath: string) => `/resolved${filePath}`);
    const parser = createParser({
      resolveComposeFilePath: resolve,
      getDefaultComposeFilePath: () => '/default.yml',
    });
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('a: 1\n'));
    await parser.getComposeFile();
    expect(resolve).toHaveBeenCalledWith('/default.yml');
    expect(fs.readFile).toHaveBeenCalledWith('/resolved/default.yml');
  });

  test('getComposeFile rethrows the original error when no logger is configured', () => {
    const parser = createParser();
    vi.mocked(fs.readFile).mockImplementation(() => {
      throw new Error('sync read failure');
    });
    expect(() => parser.getComposeFile('/a.yml')).toThrow('sync read failure');
  });

  test('getComposeFile rethrows the original error when the logger has no error method', () => {
    const parser = createParser({ getLog: () => ({}) });
    vi.mocked(fs.readFile).mockImplementation(() => {
      throw new Error('sync read failure');
    });
    expect(() => parser.getComposeFile('/a.yml')).toThrow('sync read failure');
  });
});
