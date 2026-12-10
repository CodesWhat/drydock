import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { directories, files } = vi.hoisted(() => ({
  directories: new Set<string>(),
  files: new Set<string>(),
}));

vi.mock('node:fs', () => ({
  default: {
    statSync: (candidate: string) => {
      if (directories.has(candidate)) return { isDirectory: () => true };
      if (files.has(candidate)) return { isDirectory: () => false };
      throw new Error('ENOENT');
    },
  },
}));

const root = path.join(path.parse(process.cwd()).root, 'drydock-virtual-runtime');
const MARKERS = [
  ['watchers', 'providers'],
  ['triggers', 'providers'],
  ['registries', 'providers'],
  ['authentications', 'providers'],
];

function addRuntime(base: string, skip?: number) {
  directories.add(base);
  MARKERS.forEach((segments, index) => {
    if (index === skip) return;
    for (let depth = 1; depth <= segments.length; depth += 1) {
      directories.add(path.join(base, ...segments.slice(0, depth)));
    }
  });
}

async function load() {
  vi.resetModules();
  return import('./paths.js');
}

describe('runtime/paths candidate selection', () => {
  const originalArgv1 = process.argv[1];
  const originalFunction = globalThis.Function;

  beforeEach(() => {
    directories.clear();
    files.clear();
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'cwd'));
    process.argv[1] = path.join(root, 'argv', 'bin', 'main.js');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.argv[1] = originalArgv1;
    globalThis.Function = originalFunction;
  });

  test.each(MARKERS.map((segments, index) => [segments.join('/'), index] as const))(
    'does not accept a candidate that lacks the %s marker',
    async (_marker, missing) => {
      const cwd = path.join(root, 'cwd');
      addRuntime(cwd, missing);
      directories.add(path.join(cwd, 'providers'));
      for (const name of ['watchers', 'triggers', 'registries', 'authentications']) {
        directories.add(path.join(cwd, name));
      }
      addRuntime(path.join(cwd, 'app'));
      const { resolveRuntimeRoot } = await load();
      expect(resolveRuntimeRoot()).toBe(path.join(cwd, 'app'));
    },
  );

  test('does not treat a file at a marker path as a directory', async () => {
    const cwd = path.join(root, 'cwd');
    addRuntime(cwd, 0);
    files.add(path.join(cwd, 'watchers', 'providers'));
    addRuntime(path.join(cwd, 'dist'));
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(path.join(cwd, 'dist'));
  });

  test.each([
    ['the working directory', ''],
    ['dist', 'dist'],
    ['app', 'app'],
    ['app/dist', path.join('app', 'dist')],
  ])('finds the runtime root in %s', async (_name, relative) => {
    const expected = path.join(root, 'cwd', relative);
    addRuntime(expected);
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(expected);
  });

  test('finds the runtime root beside the entry script', async () => {
    const expected = path.join(root, 'argv', 'bin');
    addRuntime(expected);
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(expected);
  });

  test('prefers the entry script directory over the working directory', async () => {
    addRuntime(path.join(root, 'argv', 'bin'));
    addRuntime(path.join(root, 'cwd'));
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(path.join(root, 'argv', 'bin'));
  });

  test('returns the first candidate when every directory exists', async () => {
    const real = await import('node:fs');
    const everything = vi
      .spyOn(real.default, 'statSync')
      .mockImplementation((() => ({ isDirectory: () => true })) as never);
    try {
      const { resolveRuntimeRoot } = await load();
      expect(resolveRuntimeRoot()).toBe(path.dirname(path.resolve(process.argv[1])));
    } finally {
      everything.mockRestore();
    }
  });

  test('uses the parent of the module directory as the first candidate', async () => {
    const moduleRoot = path.join(root, 'module-root');
    const moduleFile = path.join(moduleRoot, 'runtime', 'paths.ts');
    addRuntime(moduleRoot);
    addRuntime(path.join(root, 'argv', 'bin'));
    addRuntime(path.join(root, 'cwd'));
    // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
    (globalThis as any).Function = function (...args: string[]) {
      if (args.length === 1 && args[0] === 'return import.meta.url') {
        return () => pathToFileURL(moduleFile).href;
      }
      return originalFunction(...args);
    };
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(moduleRoot);
  });

  test('skips the module candidate when import.meta.url cannot be read', async () => {
    addRuntime(path.join(root, 'cwd'));
    // biome-ignore lint/complexity/useArrowFunction: mock constructor requires function expression
    (globalThis as any).Function = function (...args: string[]) {
      if (args.length === 1 && args[0] === 'return import.meta.url') {
        return () => {
          throw new Error('no import.meta');
        };
      }
      return originalFunction(...args);
    };
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(path.join(root, 'cwd'));
  });

  test('falls back to the working directory when nothing carries the markers', async () => {
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(path.join(root, 'cwd'));
  });

  test('caches the first answer and does not look again', async () => {
    const first = path.join(root, 'cwd', 'dist');
    addRuntime(first);
    const { resolveRuntimeRoot } = await load();
    expect(resolveRuntimeRoot()).toBe(first);
    directories.clear();
    addRuntime(path.join(root, 'cwd', 'app'));
    expect(resolveRuntimeRoot()).toBe(first);
  });

  test('resolves segments from the runtime root', async () => {
    const runtimeRoot = path.join(root, 'cwd', 'app');
    addRuntime(runtimeRoot);
    const { resolveFromRuntimeRoot } = await load();
    expect(resolveFromRuntimeRoot('store', 'dd.json')).toBe(
      path.join(runtimeRoot, 'store', 'dd.json'),
    );
  });
});

describe('runtime/paths ui directory', () => {
  beforeEach(() => {
    directories.clear();
    files.clear();
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'cwd'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('prefers the ui directory inside the runtime root', async () => {
    const runtimeRoot = path.join(root, 'cwd', 'app');
    addRuntime(runtimeRoot);
    directories.add(path.join(runtimeRoot, 'ui'));
    directories.add(path.join(root, 'cwd', 'ui'));
    const { resolveUiDirectory } = await load();
    expect(resolveUiDirectory()).toBe(path.join(runtimeRoot, 'ui'));
  });

  test('uses the ui directory beside the runtime root when there is none inside it', async () => {
    const runtimeRoot = path.join(root, 'cwd', 'app');
    addRuntime(runtimeRoot);
    directories.add(path.join(root, 'cwd', 'ui'));
    const { resolveUiDirectory } = await load();
    expect(resolveUiDirectory()).toBe(path.join(root, 'cwd', 'ui'));
  });

  test('names the inside candidate when no ui directory exists anywhere', async () => {
    const runtimeRoot = path.join(root, 'cwd', 'app');
    addRuntime(runtimeRoot);
    const { resolveUiDirectory } = await load();
    expect(resolveUiDirectory()).toBe(path.join(runtimeRoot, 'ui'));
  });
});

describe('runtime/paths confinement', () => {
  test('refuses a sibling whose name starts with the base directory name', async () => {
    const { resolveConfiguredPathWithinBase } = await load();
    const base = path.join(root, 'store');
    expect(() => resolveConfiguredPathWithinBase(base, '../store-evil/dd.json')).toThrow(
      `Path must stay inside ${base}`,
    );
    expect(() => resolveConfiguredPathWithinBase(`${base}${path.sep}`, '../store-evil')).toThrow(
      'must stay inside',
    );
  });

  test('accepts the base directory itself and nested paths that wander but stay inside', async () => {
    const { resolveConfiguredPathWithinBase } = await load();
    const base = path.join(root, 'store');
    expect(resolveConfiguredPathWithinBase(base, '.')).toBe(base);
    expect(resolveConfiguredPathWithinBase(base, 'a/../b/dd.json')).toBe(
      path.join(base, 'b', 'dd.json'),
    );
  });

  test('refuses absolute candidates and traversal with the caller label', async () => {
    const { resolveConfiguredPathWithinBase } = await load();
    const base = path.join(root, 'store');
    expect(() =>
      resolveConfiguredPathWithinBase(base, path.join(root, 'other'), { label: 'Store file' }),
    ).toThrow('Store file must be a relative path');
    expect(() => resolveConfiguredPathWithinBase(base, '../..', { label: 'Store file' })).toThrow(
      `Store file must stay inside ${base}`,
    );
  });

  test('trims the candidate and resolves it against the supplied base directory', async () => {
    const { resolveConfiguredPath } = await load();
    expect(resolveConfiguredPath('  certs/client.pem  ', { baseDir: root })).toBe(
      path.join(root, 'certs', 'client.pem'),
    );
    expect(() => resolveConfiguredPath('   ', { label: 'Cert path' })).toThrow(
      'Cert path cannot be empty',
    );
    expect(() => resolveConfiguredPath('a\0b', { label: 'Cert path' })).toThrow(
      'Cert path contains invalid null byte',
    );
  });

  test('names the value Path by default and allows absolute paths by default', async () => {
    const { resolveConfiguredPath } = await load();
    expect(() => resolveConfiguredPath('')).toThrow('Path cannot be empty');
    expect(() => resolveConfiguredPath('a\0b')).toThrow('Path contains invalid null byte');
    expect(() => resolveConfiguredPath(5 as unknown as string)).toThrow('Path must be a string');
    expect(resolveConfiguredPath(path.join(root, 'abs', 'cert.pem'))).toBe(
      path.join(root, 'abs', 'cert.pem'),
    );
  });

  test('confinement names the value Path by default', async () => {
    const { resolveConfiguredPathWithinBase } = await load();
    expect(() => resolveConfiguredPathWithinBase(root, '/etc/passwd')).toThrow(
      'Path must be a relative path',
    );
    expect(() => resolveConfiguredPathWithinBase(root, '../x')).toThrow(
      `Path must stay inside ${root}`,
    );
  });
});
