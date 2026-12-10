import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfiguredPathWithinBase, resolveRuntimeRoot } from '../runtime/paths.js';
import {
  constructComponent,
  getAvailableProviders,
  getHelpfulErrorMessage,
  type RegistryComponentKind,
  resolveComponentModuleSpecifier,
  resolveComponentRoot,
} from './component-resolution.js';

vi.mock('node:fs', () => ({
  default: {
    readdirSync: vi.fn(),
    statSync: vi.fn(),
    existsSync: vi.fn(),
  },
}));

vi.mock('../runtime/paths.js', () => ({
  resolveRuntimeRoot: vi.fn(() => '/runtime'),
  resolveConfiguredPathWithinBase: vi.fn((baseDir, candidate) => path.resolve(baseDir, candidate)),
}));

const resolveWithinBase = vi.mocked(resolveConfiguredPathWithinBase);

describe('component-resolution mutation guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.JEST_WORKER_ID;
  });

  describe('path validation labels', () => {
    test('resolveComponentRoot labels the path with the component kind', () => {
      resolveComponentRoot('watcher', 'watchers/providers');
      expect(resolveWithinBase).toHaveBeenCalledTimes(1);
      expect(resolveWithinBase).toHaveBeenCalledWith('/runtime', 'watchers/providers', {
        label: 'watcher component path',
      });
    });

    test('getAvailableProviders labels the path with the base path it was given', () => {
      fs.readdirSync.mockReturnValue([]);
      getAvailableProviders('registries/providers');
      expect(resolveWithinBase).toHaveBeenCalledWith('/runtime', 'registries/providers', {
        label: 'Provider path registries/providers',
      });
    });

    test('resolveComponentModuleSpecifier validates the module path under its own label', () => {
      fs.existsSync.mockReturnValue(false);
      resolveComponentModuleSpecifier('/runtime/triggers/providers/slack/Slack');
      expect(resolveWithinBase).toHaveBeenCalledWith('/runtime', 'triggers/providers/slack/Slack', {
        label: 'Component module path',
      });
    });
  });

  describe('getAvailableProviders failure handling', () => {
    test('returns an empty list without an error callback instead of throwing', () => {
      fs.readdirSync.mockImplementation(() => {
        throw new Error('cannot read');
      });
      expect(() => getAvailableProviders('triggers/providers')).not.toThrow();
      expect(getAvailableProviders('triggers/providers')).toEqual([]);
    });

    test('reports the base path and the underlying message exactly', () => {
      fs.readdirSync.mockImplementation(() => {
        throw new Error('boom');
      });
      const onError = vi.fn();
      getAvailableProviders('triggers/providers', onError);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        'Unable to load providers under triggers/providers: boom',
      );
    });

    test('a path that escapes the runtime root is reported, not listed', () => {
      resolveWithinBase.mockImplementationOnce(() => {
        throw new Error('Provider path ../x must stay inside /runtime');
      });
      const onError = vi.fn();
      expect(getAvailableProviders('../x', onError)).toEqual([]);
      expect(fs.readdirSync).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        'Unable to load providers under ../x: Provider path ../x must stay inside /runtime',
      );
    });
  });

  describe('resolveComponentModuleSpecifier', () => {
    test('prefers the compiled .js file over the .ts source', () => {
      fs.existsSync.mockReturnValue(true);
      expect(resolveComponentModuleSpecifier('/runtime/watchers/providers/docker/Docker')).toBe(
        pathToFileURL('/runtime/watchers/providers/docker/Docker.js').href,
      );
      expect(fs.existsSync).toHaveBeenCalledTimes(1);
    });

    test('does not return a .js url when only the .ts file exists', () => {
      fs.existsSync.mockImplementation((p: string) => p.endsWith('.ts'));
      expect(resolveComponentModuleSpecifier('/runtime/watchers/providers/docker/Docker')).toBe(
        pathToFileURL('/runtime/watchers/providers/docker/Docker.ts').href,
      );
    });

    test('falls back to the .js url when neither file exists', () => {
      fs.existsSync.mockReturnValue(false);
      expect(resolveComponentModuleSpecifier('/runtime/watchers/providers/docker/Docker')).toBe(
        pathToFileURL('/runtime/watchers/providers/docker/Docker.js').href,
      );
    });

    test('under jest a .ts-only module resolves extensionless', () => {
      process.env.JEST_WORKER_ID = '1';
      fs.existsSync.mockImplementation((p: string) => p.endsWith('.ts'));
      expect(resolveComponentModuleSpecifier('/runtime/watchers/providers/docker/Docker')).toBe(
        '/runtime/watchers/providers/docker/Docker',
      );
    });
  });

  describe('constructComponent file convention', () => {
    test('rejects a provider whose module cannot be found, naming the lowercase fallback', async () => {
      fs.existsSync.mockReturnValue(false);
      await expect(
        constructComponent('trigger', 'NoSuchProvider', 'triggers/providers'),
      ).rejects.toThrow();
      // Both convention extensions are probed against the capitalised name.
      expect(fs.existsSync).toHaveBeenCalledWith(
        '/runtime/triggers/providers/nosuchprovider/Nosuchprovider.js',
      );
      expect(fs.existsSync).toHaveBeenCalledWith(
        '/runtime/triggers/providers/nosuchprovider/Nosuchprovider.ts',
      );
    });

    test('a .ts-only convention file counts as present', async () => {
      const probed: string[] = [];
      fs.existsSync.mockImplementation((p: string) => {
        probed.push(p);
        return p === '/runtime/triggers/providers/nosuchprovider/Nosuchprovider.ts';
      });
      await expect(
        constructComponent('trigger', 'nosuchprovider', 'triggers/providers'),
      ).rejects.toThrow(/Nosuchprovider/);
      // The lowercase fallback file is never consulted once the convention file exists.
      expect(probed).not.toContain('/runtime/triggers/providers/nosuchprovider/nosuchprovider.js');
    });
  });

  describe('constructComponent against a real module', () => {
    let actualFs: typeof import('node:fs');
    let root: string;

    beforeEach(async () => {
      actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      root = actualFs.realpathSync(
        actualFs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'dd-component-')),
      );
      vi.mocked(resolveRuntimeRoot).mockReturnValue(root);
      fs.existsSync.mockImplementation((p: string) => actualFs.existsSync(p));
    });

    afterEach(() => {
      vi.mocked(resolveRuntimeRoot).mockReturnValue('/runtime');
      actualFs.rmSync(root, { recursive: true, force: true });
    });

    function writeProvider(file: string, source: string) {
      const dir = path.join(root, 'triggers', 'providers', 'demo');
      actualFs.mkdirSync(dir, { recursive: true });
      actualFs.writeFileSync(path.join(dir, file), source);
    }

    test('constructs the default export when the module has one', async () => {
      writeProvider(
        'Demo.js',
        'export default class Demo { constructor() { this.kind = "demo"; } }\n',
      );
      const instance = (await constructComponent('trigger', 'demo', 'triggers/providers')) as {
        kind: string;
      };
      expect(instance.kind).toBe('demo');
    });

    test('a module without a default export is not constructed as if it had one', async () => {
      writeProvider('demo.js', 'export const Demo = class {};\n');
      await expect(constructComponent('trigger', 'demo', 'triggers/providers')).rejects.toThrow(
        TypeError,
      );
    });
  });

  describe('getHelpfulErrorMessage', () => {
    const DOCS_ROOT = 'https://github.com/CodesWhat/drydock/tree/main/docs/configuration';
    const docsFor: Record<RegistryComponentKind, string> = {
      trigger: `${DOCS_ROOT}/triggers`,
      watcher: `${DOCS_ROOT}/watchers`,
      registry: `${DOCS_ROOT}/registries`,
      authentication: `${DOCS_ROOT}/authentications`,
      agent: `${DOCS_ROOT}/agents`,
    };

    test.each(Object.keys(docsFor) as RegistryComponentKind[])(
      'builds the full unknown-provider message for %s',
      (kind) => {
        const message = getHelpfulErrorMessage(kind, 'MyProv', 'Cannot find module x', [
          'alpha',
          'beta',
        ]);
        const envKind = kind.toUpperCase();
        expect(message).toBe(
          [
            `Unknown ${kind} provider: 'MyProv'.`,
            `  (Check your environment variables - this comes from: DD_${envKind}_MYPROV_*)`,
            `  Available ${kind} providers: alpha, beta`,
            `  For more information, visit: ${docsFor[kind]}`,
          ].join('\n'),
        );
      },
    );

    test('omits the available providers and docs link when none are known', () => {
      expect(getHelpfulErrorMessage('registry', 'hub', 'Cannot find module x', [])).toBe(
        [
          "Unknown registry provider: 'hub'.",
          '  (Check your environment variables - this comes from: DD_REGISTRY_HUB_*)',
        ].join('\n'),
      );
    });

    test('lists a single available provider', () => {
      const message = getHelpfulErrorMessage('trigger', 'x', 'Cannot find module y', ['only']);
      expect(message).toContain('\n  Available trigger providers: only\n  For more information');
    });

    test('keeps the generic message for any other error', () => {
      expect(getHelpfulErrorMessage('trigger', 'slack', 'ECONNRESET', ['alpha'])).toBe(
        'Error when registering component slack (ECONNRESET)',
      );
    });
  });
});
