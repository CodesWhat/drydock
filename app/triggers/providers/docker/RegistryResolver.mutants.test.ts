import { describe, expect, test, vi } from 'vitest';
import RegistryResolver from './RegistryResolver.js';

function createManager(overrides: Record<string, unknown> = {}) {
  return {
    getAuthPull: vi.fn(),
    getImageFullName: vi.fn(),
    ...overrides,
  };
}

describe('RegistryResolver mutation pins', () => {
  describe('normalizeRegistryHost', () => {
    test('only treats a leading scheme as a scheme', () => {
      const resolver = new RegistryResolver();

      expect(resolver.normalizeRegistryHost('xhttps://ghcr.io')).toBe('xhttps://ghcr.io');
      expect(resolver.normalizeRegistryHost('ghcr.io/path/http://x')).toBe('ghcr.io/path/http://x');
    });

    test('lets the URL parser canonicalise http and https hosts', () => {
      const resolver = new RegistryResolver();

      expect(resolver.normalizeRegistryHost('http://Registry.Example.com:80/')).toBe(
        'registry.example.com',
      );
      expect(resolver.normalizeRegistryHost('HTTPS://GHCR.io:443/v2/')).toBe('ghcr.io');
    });

    test('strips a trailing v2 segment only at the end', () => {
      const resolver = new RegistryResolver();

      expect(resolver.normalizeRegistryHost('ghcr.io/v2/foo')).toBe('ghcr.io/v2/foo');
      expect(resolver.normalizeRegistryHost('ghcr.io/v2')).toBe('ghcr.io');
      expect(resolver.normalizeRegistryHost('ghcr.io/V2/')).toBe('ghcr.io');
    });

    test('strips trailing slashes only at the end', () => {
      const resolver = new RegistryResolver();

      expect(resolver.normalizeRegistryHost('ghcr.io/a/b')).toBe('ghcr.io/a/b');
      expect(resolver.normalizeRegistryHost('ghcr.io/')).toBe('ghcr.io');
      expect(resolver.normalizeRegistryHost('ghcr.io//')).toBe('ghcr.io');
    });
  });

  describe('buildRegistryLookupCandidates', () => {
    test('returns just the image when it has no registry object', () => {
      const resolver = new RegistryResolver();
      const image = { name: 'nginx' };

      expect(resolver.buildRegistryLookupCandidates(image)).toEqual([image]);
    });

    test('adds a v2-stripped candidate only when v2 is the trailing segment', () => {
      const resolver = new RegistryResolver();

      const midPath = resolver.buildRegistryLookupCandidates({
        name: 'nginx',
        registry: { url: 'https://ghcr.io/v2/x' },
      });
      expect(midPath).toHaveLength(4);

      const trailing = resolver.buildRegistryLookupCandidates({
        name: 'nginx',
        registry: { url: 'https://ghcr.io/v2' },
      });
      expect(trailing).toHaveLength(5);
      expect(trailing[4].registry.url).toBe('https://ghcr.io');
    });
  });

  describe('isRegistryManagerCompatible', () => {
    test('rejects null and function-valued registries', () => {
      const resolver = new RegistryResolver();
      const fnManager = Object.assign(() => undefined, {
        getAuthPull: vi.fn(),
        getImageFullName: vi.fn(),
      });

      expect(resolver.isRegistryManagerCompatible(null)).toBe(false);
      expect(resolver.isRegistryManagerCompatible(fnManager)).toBe(false);
    });
  });

  describe('createAnonymousRegistryManager', () => {
    test('returns undefined for a container without an image or registry', () => {
      const resolver = new RegistryResolver();
      const log = { info: vi.fn() };

      expect(resolver.createAnonymousRegistryManager(undefined, log)).toBeUndefined();
      expect(resolver.createAnonymousRegistryManager({}, log)).toBeUndefined();
      expect(
        resolver.createAnonymousRegistryManager({ image: { name: 'nginx' } }, log),
      ).toBeUndefined();
      expect(log.info).not.toHaveBeenCalled();
    });

    test('returns undefined when the image name is not a string', () => {
      const resolver = new RegistryResolver();

      expect(
        resolver.createAnonymousRegistryManager(
          { image: { registry: { url: 'ghcr.io' } } },
          { info: vi.fn() },
        ),
      ).toBeUndefined();
    });

    test('tolerates a logger without an info method', () => {
      const resolver = new RegistryResolver();

      expect(
        resolver.createAnonymousRegistryManager(
          { image: { name: 'nginx', registry: { name: 'ghcr', url: 'ghcr.io' } } },
          {},
        ),
      ).toBeDefined();
    });

    test('strips every leading slash from the image name and tags the pipeline errors', () => {
      const resolver = new RegistryResolver();
      const anonymous = resolver.createAnonymousRegistryManager(
        { image: { name: 'nginx', registry: { name: 'ghcr', url: 'ghcr.io' } } },
        { info: vi.fn() },
      );

      expect(anonymous.getImageFullName({ name: '//library/nginx' }, '1')).toBe(
        'ghcr.io/library/nginx:1',
      );

      let nameError: any;
      try {
        anonymous.getImageFullName({ name: '/' }, '1');
      } catch (error) {
        nameError = error;
      }
      expect(nameError.code).toBe('registry-image-name-missing');
      expect(nameError.source).toBe('RegistryResolver');

      let tagError: any;
      try {
        anonymous.getImageFullName({ name: 'nginx' }, ' ');
      } catch (error) {
        tagError = error;
      }
      expect(tagError.code).toBe('registry-image-tag-missing');
      expect(tagError.source).toBe('RegistryResolver');
    });
  });

  describe('getRequiredRegistryManagerMethods', () => {
    test('only requires normalizeImage on request', () => {
      const resolver = new RegistryResolver();

      expect(resolver.getRequiredRegistryManagerMethods()).toEqual([
        'getAuthPull',
        'getImageFullName',
      ]);
      expect(resolver.getRequiredRegistryManagerMethods(true)).toEqual([
        'getAuthPull',
        'getImageFullName',
        'normalizeImage',
      ]);
    });
  });

  describe('ensureCompatibleRegistryManager', () => {
    test('accepts a manager without normalizeImage by default', () => {
      const resolver = new RegistryResolver();
      const manager = createManager();

      expect(resolver.ensureCompatibleRegistryManager(manager)).toBe(manager);
      expect(resolver.ensureCompatibleRegistryManager(undefined)).toBeUndefined();
    });

    test('rejects a manager without normalizeImage when it is required', () => {
      const resolver = new RegistryResolver();

      expect(() =>
        resolver.ensureCompatibleRegistryManager(createManager(), {
          source: 'test',
          registryName: 'hub',
          requireNormalizeImage: true,
        }),
      ).toThrow('Registry manager "hub" is misconfigured (test)');
    });

    test('names the unknown source and an empty method list by default', () => {
      const resolver = new RegistryResolver();
      let caught: any;
      try {
        resolver.ensureCompatibleRegistryManager({}, { registryName: 'hub' });
      } catch (error) {
        caught = error;
      }

      expect(caught.message).toBe(
        'Registry manager "hub" is misconfigured (unknown); expected methods: ',
      );
      expect(caught.code).toBe('registry-manager-misconfigured');
      expect(caught.source).toBe('RegistryResolver');
    });
  });

  describe('findRegistryManagerByName', () => {
    test('defaults the method list and normalizeImage requirement', () => {
      const resolver = new RegistryResolver();
      const manager = createManager();

      expect(resolver.findRegistryManagerByName({ hub: manager }, { registryName: 'hub' })).toBe(
        manager,
      );
      expect(() =>
        resolver.findRegistryManagerByName({ hub: {} }, { registryName: 'hub' }),
      ).toThrow(/\(lookup by name\); expected methods: $/);
    });
  });

  describe('findRegistryManagerByImageMatch', () => {
    test('defaults the method list and normalizeImage requirement', () => {
      const resolver = new RegistryResolver();
      const manager = createManager({ match: () => true });
      const container = { image: { name: 'app', registry: { url: 'ghcr.io' } } };

      expect(
        resolver.findRegistryManagerByImageMatch(container, { debug: vi.fn() }, { m: manager }),
      ).toBe(manager);
      expect(() =>
        resolver.findRegistryManagerByImageMatch(
          container,
          { debug: vi.fn() },
          { m: { match: () => true } },
          { registryName: 'm' },
        ),
      ).toThrow(/\(lookup by image match\); expected methods: $/);
    });

    test('tolerates a logger without a debug method', () => {
      const resolver = new RegistryResolver();
      const manager = createManager({ match: () => true });

      expect(
        resolver.findRegistryManagerByImageMatch(
          { image: { name: 'app', registry: { url: 'ghcr.io' } } },
          {},
          { m: manager },
        ),
      ).toBe(manager);
    });
  });

  describe('createUnsupportedRegistryManagerError', () => {
    test('builds a typed error that lists known registries or none', () => {
      const resolver = new RegistryResolver();

      const none: any = resolver.createUnsupportedRegistryManagerError(undefined, 'hub');
      expect(none.message).toBe(
        'Unsupported registry manager "hub". Known registries: none. Configure a matching registry or provide a valid registry URL.',
      );
      expect(none.code).toBe('registry-manager-unsupported');
      expect(none.source).toBe('RegistryResolver');

      const some: any = resolver.createUnsupportedRegistryManagerError({ a: {}, b: {} }, 'hub');
      expect(some.message).toContain('Known registries: a, b.');
    });
  });

  describe('resolveRegistryManager', () => {
    test('reports an undefined registry name for containers without registry details', () => {
      const resolver = new RegistryResolver();
      const log = {};

      for (const container of [undefined, {}, { image: { name: 'x' } }]) {
        expect(() => resolver.resolveRegistryManager(container, log, {})).toThrow(
          'Unsupported registry manager "undefined"',
        );
      }
    });

    test('resolves by name for an undefined container when a name is supplied', () => {
      const resolver = new RegistryResolver();
      const manager = createManager({ match: () => true });

      expect(
        resolver.resolveRegistryManager(undefined, {}, { hub: manager }, { registryName: 'hub' }),
      ).toBe(manager);
    });

    test('warns about a by-name registry that does not serve the image', () => {
      const resolver = new RegistryResolver();
      const manager = createManager({ match: () => false });
      const warn = vi.fn();
      const container = {
        image: { name: 'app', registry: { name: 'ghcr', url: 'other.example' } },
      };

      expect(() => resolver.resolveRegistryManager(container, { warn }, { ghcr: manager })).toThrow(
        'Unsupported registry manager "ghcr"',
      );
      expect(warn).toHaveBeenCalledWith(
        'Registry "ghcr" does not serve the image registry; ignoring it for this image',
      );
    });

    test.each([[undefined], [{}], [{ image: { name: 'x' } }]])(
      'still warns when the container carries no registry details (%j)',
      (container) => {
        const resolver = new RegistryResolver();
        const manager = createManager({ match: () => false });
        const warn = vi.fn();

        expect(() =>
          resolver.resolveRegistryManager(
            container,
            { warn },
            { hub: manager },
            { registryName: 'hub' },
          ),
        ).toThrow('Unsupported registry manager "hub"');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/does not serve the image registry; ignoring it for this image$/),
        );
      },
    );

    test('does not need a warn method or a logger to ignore a non-serving registry', () => {
      const resolver = new RegistryResolver();
      const manager = createManager({ match: () => false });

      expect(() =>
        resolver.resolveRegistryManager(
          undefined,
          undefined,
          { hub: manager },
          { registryName: 'hub' },
        ),
      ).toThrow('Unsupported registry manager "hub"');
      expect(() =>
        resolver.resolveRegistryManager(
          { image: { name: 'x' } },
          {},
          { hub: manager },
          { registryName: 'hub' },
        ),
      ).toThrow('Unsupported registry manager "hub"');
    });
  });
});
