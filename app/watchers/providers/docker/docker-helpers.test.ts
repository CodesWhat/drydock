import { describe, expect, test, vi } from 'vitest';
import log from '../../../log/index.js';

import {
  buildFallbackContainerReport,
  canonicalizeContainerName,
  getContainerConfigValue,
  getContainerDisplayName,
  getContainerName,
  getFirstConfigBoolean,
  getFirstConfigNumber,
  getFirstConfigString,
  getImageForRegistryLookup,
  getImageReferenceCandidates,
  getImageReferenceCandidatesFromPattern,
  getImgsetSpecificity,
  getInspectValueByPath,
  getOldContainers,
  getOrderedRepoDigests,
  getRawContainerName,
  getRepoDigest,
  getResolvedImgsetConfiguration,
  getSemverTagFromInspectPath,
  getStillInWatchScopeContainerIds,
  isDigestToWatch,
  shouldUpdateDisplayNameFromContainerName,
} from './docker-helpers.js';

vi.mock('../../../util/parse-image-name.js', () => ({
  default: vi.fn((value: string) => {
    if (value === 'ghcr.io/team/service') {
      return { domain: 'ghcr.io', path: 'team/service' };
    }
    if (value === 'ghcr.io/library/nginx') {
      return { domain: 'ghcr.io', path: 'library/nginx' };
    }
    if (value === 'ghcr.io/team/service') {
      return { domain: 'ghcr.io', path: 'team/service' };
    }
    if (value === 'my-registry.local') {
      return { domain: undefined, path: 'my-registry.local' };
    }
    if (value === 'library/nginx') {
      return { domain: undefined, path: 'library/nginx' };
    }
    if (value === 'docker.io') {
      return { domain: undefined, path: undefined };
    }
    throw new Error('invalid pattern');
  }),
}));

describe('docker helper extraction module', () => {
  test('reads nested config string/number values from multiple path aliases', () => {
    const input = {
      token: {
        endpoint: ' https://idp.example.com/oauth/token ',
      },
      timeout: '5000',
    };

    expect(getFirstConfigString(input, ['token.url', 'token.endpoint'])).toBe(
      'https://idp.example.com/oauth/token',
    );
    expect(getFirstConfigNumber(input, ['x.y', 'timeout'])).toBe(5000);
    expect(getFirstConfigString({ token: { endpoint: 123 } }, ['token.endpoint'])).toBeUndefined();
    expect(getFirstConfigString({}, ['missing.path'])).toBeUndefined();
    expect(getFirstConfigNumber({ value: 42 }, ['value'])).toBe(42);
  });

  test('getOldContainers should return empty arrays when inputs are missing', () => {
    expect(getOldContainers(undefined as any, [{ id: 'a' } as any])).toEqual([]);
    expect(getOldContainers([{ id: 'a' } as any], undefined as any)).toEqual([]);
  });

  test('getOldContainers should keep only store entries that are no longer present', () => {
    expect(
      getOldContainers([{ id: 'keep' } as any], [{ id: 'keep' } as any, { id: 'drop' } as any]),
    ).toEqual([{ id: 'drop' }]);
  });

  describe('getStillInWatchScopeContainerIds (#869)', () => {
    test('excludes a container id that was returned by Docker but filtered out of watch scope', () => {
      const result = getStillInWatchScopeContainerIds(
        [{ Id: 'running-unwatched' }],
        [],
        [{ id: 'running-unwatched' } as any],
      );

      expect(result.has('running-unwatched')).toBe(false);
    });

    test('keeps a container id that passed the watch-scope filter', () => {
      const result = getStillInWatchScopeContainerIds(
        [{ Id: 'running-watched' }],
        [{ Id: 'running-watched' }],
        [{ id: 'running-watched' } as any],
      );

      expect(result.has('running-watched')).toBe(true);
    });

    test('keeps a container id absent from the raw Docker list entirely (e.g. stopped with WATCHALL=false)', () => {
      const result = getStillInWatchScopeContainerIds([], [], [{ id: 'stopped-app' } as any]);

      expect(result.has('stopped-app')).toBe(true);
    });

    test('ignores non-string or empty Id values when building raw/filtered id sets', () => {
      const result = getStillInWatchScopeContainerIds(
        [{ Id: 123 }, { Id: '' }, { Id: 'known' }],
        [{ Id: undefined }, { Id: 'known' }],
        [{ id: 'known' } as any],
      );

      expect(result.has('known')).toBe(true);
    });
  });

  test('getContainerDisplayName should honor trimmed overrides and fall back cleanly', () => {
    expect(getContainerDisplayName('web', 'ignored', '  custom name  ')).toBe('  custom name  ');
    expect(getContainerDisplayName('web', 'ignored', '   ')).toBe('web');
  });

  test('resolves image lookup candidates from image override and legacy url', () => {
    expect(
      getImageForRegistryLookup({
        registry: { lookupImage: 'ghcr.io/team/service' },
        name: 'ignored/name',
        tag: { value: 'latest' },
      } as any),
    ).toEqual(
      expect.objectContaining({
        name: 'team/service',
        registry: expect.objectContaining({ url: 'ghcr.io' }),
      }),
    );

    expect(
      getImageForRegistryLookup({
        registry: { lookupUrl: 'https://registry-1.docker.io' },
        name: 'library/nginx',
        tag: { value: 'latest' },
      } as any),
    ).toEqual(
      expect.objectContaining({
        registry: expect.objectContaining({ url: 'registry-1.docker.io' }),
      }),
    );
  });

  test('getImageForRegistryLookup should keep the original image when the lookup URL is invalid', () => {
    const image = {
      name: 'library/nginx',
      registry: {
        lookupUrl: 'http://[',
        url: 'registry.example.com',
      },
    } as any;

    expect(getImageForRegistryLookup(image)).toBe(image);
  });

  test('getImageForRegistryLookup should treat a bare registry hostname as the lookup target', () => {
    expect(
      getImageForRegistryLookup({
        name: 'library/nginx',
        registry: {
          lookupImage: 'my-registry.local',
          url: 'registry.example.com',
        },
      } as any),
    ).toEqual(
      expect.objectContaining({
        name: 'library/nginx',
        registry: expect.objectContaining({
          url: 'my-registry.local',
        }),
      }),
    );
  });

  test('getImageForRegistryLookup should keep the original image when parsing yields no path', () => {
    const image = {
      name: 'library/nginx',
      registry: {
        lookupImage: 'docker.io',
        url: 'registry.example.com',
      },
    } as any;

    expect(getImageForRegistryLookup(image)).toBe(image);
  });

  test('getImageForRegistryLookup should return the original image when the lookup value is blank', () => {
    const image = {
      name: 'library/nginx',
      registry: {
        lookupImage: '   ',
        url: 'registry.example.com',
      },
    } as any;

    expect(getImageForRegistryLookup(image)).toBe(image);
  });

  test('getImageReferenceCandidatesFromPattern should normalize registry domains and library prefixes', () => {
    expect(getImageReferenceCandidatesFromPattern('ghcr.io/library/nginx')).toEqual(
      expect.arrayContaining(['library/nginx', 'nginx', 'ghcr.io/library/nginx', 'ghcr.io/nginx']),
    );
    expect(getImageReferenceCandidatesFromPattern('ghcr.io/team/service')).toEqual(
      expect.arrayContaining([
        'team/service',
        'docker.io/team/service',
        'registry-1.docker.io/team/service',
        'ghcr.io/team/service',
      ]),
    );
    expect(getImageReferenceCandidatesFromPattern('   ')).toEqual([]);
    expect(getImageReferenceCandidatesFromPattern('docker.io')).toEqual(['docker.io']);
  });

  test('getImgsetSpecificity should detect matches and mismatch fallbacks', () => {
    expect(getImgsetSpecificity('   ', { domain: 'ghcr.io', path: 'library/nginx' })).toBe(-1);
    expect(
      getImgsetSpecificity('ghcr.io/library/nginx', { domain: 'ghcr.io', path: 'library/nginx' }),
    ).toBeGreaterThan(0);
    expect(
      getImgsetSpecificity('missing/example', { domain: 'ghcr.io', path: 'library/nginx' }),
    ).toBe(-1);
    expect(
      getImgsetSpecificity('ghcr.io/library/nginx', { domain: undefined, path: undefined }),
    ).toBe(-1);
  });

  test('configuration helpers should resolve aliases and preserve precedence', () => {
    expect(
      getResolvedImgsetConfiguration('service', {
        includeTags: 'first',
        exclude: 'second',
        transform: 'third',
        tag: { family: 'family' },
        linkTemplate: 'link',
        displayName: 'display',
        displayIcon: 'icon',
        triggerInclude: 'trigger-in',
        triggerExclude: 'trigger-out',
        lookupImage: 'ghcr.io/team/service',
        lookupUrl: 'https://registry-1.docker.io',
        watchDigest: 'digest',
        inspectTagPath: 'Config.Labels.version',
      }),
    ).toEqual(
      expect.objectContaining({
        name: 'service',
        includeTags: 'first',
        excludeTags: 'second',
        transformTags: 'third',
        tagFamily: 'family',
        linkTemplate: 'link',
        displayName: 'display',
        displayIcon: 'icon',
        triggerInclude: 'trigger-in',
        triggerExclude: 'trigger-out',
        registryLookupImage: 'ghcr.io/team/service',
        registryLookupUrl: 'https://registry-1.docker.io',
        watchDigest: 'digest',
        inspectTagPath: 'Config.Labels.version',
      }),
    );

    expect(getContainerConfigValue('  label ', 'fallback')).toBe('label');
    expect(getContainerConfigValue(undefined, ' fallback ')).toBe('fallback');
  });

  test('dead flat imgset tagFamily alias no longer resolves; only nested tag.family works (#498)', () => {
    expect(
      getResolvedImgsetConfiguration('service', {
        tagFamily: 'loose',
      }).tagFamily,
    ).toBeUndefined();

    expect(
      getResolvedImgsetConfiguration('service', {
        tag: { family: 'loose' },
      }).tagFamily,
    ).toBe('loose');
  });

  test('resolves nested imgset tag.ceiling', () => {
    expect(
      getResolvedImgsetConfiguration('service', { tag: { ceiling: 'minor' } }).tagCeiling,
    ).toBe('minor');
    expect(getResolvedImgsetConfiguration('service', {}).tagCeiling).toBeUndefined();
  });

  test('resolves nested imgset tag.pin.info booleans without reviving flat aliases (#498)', () => {
    expect(
      getResolvedImgsetConfiguration('service', {
        tag: { pin: { info: 'false' } },
        tagPinInfo: true,
      }).tagPinInfo,
    ).toBe(false);
    expect(
      getResolvedImgsetConfiguration('service', {
        tagPinInfo: false,
      }).tagPinInfo,
    ).toBeUndefined();

    expect(getFirstConfigBoolean({ value: true }, ['value'])).toBe(true);
    expect(getFirstConfigBoolean({ value: ' FALSE ' }, ['value'])).toBe(false);
    expect(getFirstConfigBoolean({ value: 'invalid' }, ['value'])).toBeUndefined();
  });

  test('numeric and inspect helpers should handle empty and missing inputs', () => {
    expect(getFirstConfigNumber({ nested: { value: ' 17 ' } }, ['missing', 'nested.value'])).toBe(
      17,
    );
    expect(getFirstConfigNumber({ nested: { value: 'nan' } }, ['nested.value'])).toBeUndefined();
    expect(getInspectValueByPath({}, '')).toBeUndefined();
    expect(getInspectValueByPath({ a: null }, 'a/b')).toBeUndefined();
    expect(
      getInspectValueByPath({ Config: { Labels: { version: '1.2.3' } } }, 'Config/Labels/version'),
    ).toBe('1.2.3');
    expect(getInspectValueByPath({ Config: null }, 'Config/Labels/version')).toBeUndefined();
    expect(
      getSemverTagFromInspectPath(
        { Config: { Labels: { version: 'v2.0.0' } } },
        'Config/Labels/version',
        's/v//',
      ),
    ).toBe('2.0.0');
    expect(
      getSemverTagFromInspectPath(
        { Config: { Labels: { version: '  ' } } },
        'Config/Labels/version',
        's/v//',
      ),
    ).toBeUndefined();
    expect(getSemverTagFromInspectPath({}, 'Config/Labels/version', 's/v//')).toBeUndefined();
    expect(getRepoDigest({ RepoDigests: [] })).toBeUndefined();
    expect(getRepoDigest({ RepoDigests: ['repo@sha256:abc123'] })).toBe('sha256:abc123');
  });

  describe('getOrderedRepoDigests (#669)', () => {
    test('returns undefined when RepoDigests is empty or undefined', () => {
      expect(getOrderedRepoDigests({ RepoDigests: [] })).toBeUndefined();
      expect(getOrderedRepoDigests({} as any)).toBeUndefined();
    });

    test('returns the full list, in order, when no reference candidates are supplied', () => {
      expect(
        getOrderedRepoDigests({
          RepoDigests: ['acme/service@sha256:one', 'other/service@sha256:two'],
        }),
      ).toEqual(['sha256:one', 'sha256:two']);
    });

    test('prefers the entry matching the container repo when a foreign-repo entry comes first (#669)', () => {
      const referenceCandidates = getImageReferenceCandidates('acme/service', 'ghcr.io');

      const result = getOrderedRepoDigests(
        {
          RepoDigests: ['unrelated/other-image@sha256:foreign', 'ghcr.io/acme/service@sha256:mine'],
        },
        referenceCandidates,
      );

      expect(result).toEqual(['sha256:mine']);
    });

    test('returns every matching entry in original order when several entries match', () => {
      const referenceCandidates = getImageReferenceCandidates('acme/service', 'ghcr.io');

      const result = getOrderedRepoDigests(
        {
          RepoDigests: [
            'ghcr.io/acme/service@sha256:first',
            'unrelated/other-image@sha256:foreign',
            'ghcr.io/acme/service@sha256:second',
          ],
        },
        referenceCandidates,
      );

      expect(result).toEqual(['sha256:first', 'sha256:second']);
    });

    test('falls back to the full list, in original order, when no entry matches any candidate', () => {
      const referenceCandidates = getImageReferenceCandidates('acme/service', 'ghcr.io');

      const result = getOrderedRepoDigests(
        {
          RepoDigests: ['unrelated/other-image@sha256:foreign', 'another/one@sha256:also-foreign'],
        },
        referenceCandidates,
      );

      expect(result).toEqual(['sha256:foreign', 'sha256:also-foreign']);
    });

    test('ignores malformed RepoDigests entries lacking an "@" separator', () => {
      expect(getOrderedRepoDigests({ RepoDigests: ['malformed-entry'] })).toBeUndefined();
    });

    test('ignores entries with an empty repo or digest component', () => {
      expect(getOrderedRepoDigests({ RepoDigests: ['acme/service@'] })).toBeUndefined();
      expect(getOrderedRepoDigests({ RepoDigests: ['@sha256:orphan'] })).toBeUndefined();
      // A well-formed entry still wins over malformed siblings.
      expect(
        getOrderedRepoDigests({
          RepoDigests: ['acme/service@', '@sha256:orphan', 'acme/service@sha256:good'],
        }),
      ).toEqual(['sha256:good']);
    });
  });

  describe('installation digest default and explicit exceptions', () => {
    const cases = [
      { tag: 'latest', automatic: true },
      { tag: '1.4.5-alpine', automatic: true },
      { tag: 'sha256:abc', automatic: true },
      { tag: 'unknown', automatic: false },
      { tag: undefined, automatic: false },
    ].flatMap(({ tag, automatic }) =>
      [undefined, true, false].flatMap((defaultValue) =>
        [undefined, '', 'true', 'false'].map((explicit) => ({
          tag,
          defaultValue,
          explicit,
          expected: explicit ? explicit === 'true' : (defaultValue ?? automatic),
        })),
      ),
    );

    test.each(cases)(
      'tag=$tag default=$defaultValue explicit=$explicit resolves to $expected',
      ({ tag, defaultValue, explicit, expected }) => {
        expect(
          isDigestToWatch(
            explicit,
            { domain: 'ghcr.io', path: 'acme/service' },
            false,
            'floating',
            tag,
            undefined,
            defaultValue,
          ),
        ).toBe(expected);
      },
    );
  });

  test('digest watch defaults require a meaningful current tag', () => {
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        false,
        'floating',
        undefined,
        'repo@sha256:abc',
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        false,
        'floating',
        '',
        'repo@sha256:abc',
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        false,
        'floating',
        'unknown',
        'repo@sha256:abc',
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        false,
        'floating',
        'latest',
        'repo@sha256:abc',
      ),
    ).toBe(true);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        false,
        'floating',
        'latest',
        'repo:latest',
      ),
    ).toBe(true);
  });

  test('isDigestToWatch should honor an explicit digest label and warn on Docker Hub', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(
      isDigestToWatch('true', { domain: 'docker.io', path: 'library/nginx' }, false, 'floating'),
    ).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'Watching digest for image library/nginx with domain docker.io may result in throttled requests',
    );

    warnSpy.mockRestore();
  });

  test('isDigestToWatch warns for index.docker.io subdomain when explicit digest label is true', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(
      isDigestToWatch(
        'true',
        { domain: 'index.docker.io', path: 'library/nginx' },
        false,
        'floating',
      ),
    ).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'Watching digest for image library/nginx with domain index.docker.io may result in throttled requests',
    );

    warnSpy.mockRestore();
  });

  test('isDigestToWatch warns for empty domain when explicit digest label is true', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(
      isDigestToWatch('true', { domain: undefined, path: 'library/nginx' }, false, 'floating'),
    ).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'Watching digest for image library/nginx with domain docker.io may result in throttled requests',
    );

    warnSpy.mockRestore();
  });

  test('isDigestToWatch should not warn when an explicit digest label is false', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    expect(
      isDigestToWatch('false', { domain: 'docker.io', path: 'library/nginx' }, false, 'floating'),
    ).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  test('falls back to normalized pattern when parser throws for image candidates', () => {
    expect(getImageReferenceCandidatesFromPattern('INVALID[')).toEqual(['invalid[']);
  });

  test('logs the pattern it could not parse when falling back to the normalized value', () => {
    const debugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    getImageReferenceCandidatesFromPattern('  Bad[Pattern ');

    expect(debugSpy).toHaveBeenCalledWith(
      'Invalid imgset image pattern "Bad[Pattern" - using normalized value',
    );
    debugSpy.mockRestore();
  });

  test('logs the lookup url it could not parse when keeping the image defaults', () => {
    const debugSpy = vi.spyOn(log, 'debug').mockImplementation(() => undefined);

    getImageForRegistryLookup({
      name: 'library/nginx',
      registry: { lookupUrl: ' http://[ ', url: 'registry.example.com' },
    } as any);

    expect(debugSpy).toHaveBeenCalledWith(
      'Invalid registry lookup URL "http://[" - using image defaults',
    );
    debugSpy.mockRestore();
  });

  test('extracts inspect path and semver tag from transformed value', () => {
    const inspect = {
      Config: {
        Labels: {
          'org.opencontainers.image.version': 'v1.25.0',
        },
      },
    };

    expect(getInspectValueByPath(inspect, 'Config/Labels/org.opencontainers.image.version')).toBe(
      'v1.25.0',
    );

    expect(
      getSemverTagFromInspectPath(
        inspect,
        'Config/Labels/org.opencontainers.image.version',
        's/v//',
      ),
    ).toBe('1.25.0');
  });

  test('getImageForRegistryLookup should default to the Docker Hub registry when no domain is provided', () => {
    expect(
      getImageForRegistryLookup({
        name: 'ignored/name',
        registry: {
          lookupImage: 'library/nginx',
          url: 'registry.example.com',
        },
      } as any),
    ).toEqual(
      expect.objectContaining({
        name: 'library/nginx',
        registry: expect.objectContaining({
          url: 'registry-1.docker.io',
        }),
      }),
    );
  });

  test('getImageForRegistryLookup should keep the original image when no lookup override exists', () => {
    const image = {
      name: 'library/nginx',
      registry: {
        url: 'registry.example.com',
      },
    } as any;

    expect(getImageForRegistryLookup(image)).toBe(image);
  });

  test('keeps digest-watch defaults and display-name update rule behavior', () => {
    // Floating tags are mutable aliases, so they default to digest watch even on Docker Hub.
    expect(
      isDigestToWatch(undefined as any, { domain: undefined }, false, 'floating', 'latest'),
    ).toBe(true);
    expect(isDigestToWatch(undefined as any, { domain: '' }, false, 'floating', 'latest')).toBe(
      true,
    );
    expect(
      isDigestToWatch(undefined as any, { domain: 'docker.io' }, false, 'floating', 'latest'),
    ).toBe(true);
    expect(
      isDigestToWatch(undefined as any, { domain: 'ghcr.io' }, false, 'floating', 'latest'),
    ).toBe(true);

    // Specific (fully-pinned) semver releases with a meaningful current tag now
    // default to digest watching, same as floating tags — pinned tags are
    // immutable by name but the underlying image can still be rebuilt in place
    // under the same tag, so digest watching is the only way to detect that (#498).
    expect(
      isDigestToWatch(undefined as any, { domain: 'ghcr.io' }, true, 'specific', '1.4.5'),
    ).toBe(true);
    expect(
      isDigestToWatch(undefined as any, { domain: 'docker.io' }, true, 'specific', '1.4.5'),
    ).toBe(true);

    // Floating semver aliases (v3, 1.4): same-tag digest comparison is the safe default.
    expect(isDigestToWatch(undefined as any, { domain: 'ghcr.io' }, true, 'floating', '1.4')).toBe(
      true,
    );
    expect(
      isDigestToWatch(undefined as any, { domain: 'docker.io' }, true, 'floating', '1.4'),
    ).toBe(true);

    // Digest-pinned images have no tag-comparison path, so they default to digest watch
    // even on Docker Hub.
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'portainer/agent' },
        false,
        'floating',
        'sha256:abc123',
      ),
    ).toBe(true);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: undefined, path: 'portainer/agent' },
        false,
        'floating',
        'sha256:abc123',
      ),
    ).toBe(true);

    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'portainer/agent' },
        true,
        'floating',
        'sha256:abc123',
      ),
    ).toBe(true);

    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'portainer/agent' },
        false,
        'floating',
        'latest',
        'sha256:abc123',
      ),
    ).toBe(true);

    expect(shouldUpdateDisplayNameFromContainerName('new', 'old', 'old')).toBe(true);
    expect(shouldUpdateDisplayNameFromContainerName('new', 'old', 'custom')).toBe(false);
  });

  test('pinned specific semver tags default to digest watching when a meaningful current tag exists (#498)', () => {
    // Docker Hub domain
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        true,
        'specific',
        '1.4.5',
      ),
    ).toBe(true);
    // Non-Hub domain
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'ghcr.io', path: 'acme/service' },
        true,
        'specific',
        '1.4.5',
      ),
    ).toBe(true);
  });

  test('explicit dd.watch.digest=false override still wins for pinned specific semver tags', () => {
    expect(
      isDigestToWatch(
        'false',
        { domain: 'docker.io', path: 'library/nginx' },
        true,
        'specific',
        '1.4.5',
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        'false',
        { domain: 'ghcr.io', path: 'acme/service' },
        true,
        'specific',
        '1.4.5',
      ),
    ).toBe(false);
  });

  test('pinned specific semver tags without a meaningful current tag still default to no digest watch', () => {
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        true,
        'specific',
        undefined,
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        true,
        'specific',
        '',
      ),
    ).toBe(false);
    expect(
      isDigestToWatch(
        undefined as any,
        { domain: 'docker.io', path: 'library/nginx' },
        true,
        'specific',
        'unknown',
      ),
    ).toBe(false);
  });

  test('builds fallback container report and preserves existing updateKind', () => {
    const withoutKind = buildFallbackContainerReport(
      {
        id: 'c1',
        name: 'web',
        result: { message: 'old' },
      } as any,
      'failed to process',
    );
    expect(withoutKind.changed).toBe(false);
    expect(withoutKind.container.result).toBeUndefined();
    expect(withoutKind.container.error).toEqual({ message: 'failed to process' });
    expect(withoutKind.container.updateAvailable).toBe(false);
    expect(withoutKind.container.updateKind).toEqual({ kind: 'unknown' });

    const withKind = buildFallbackContainerReport(
      {
        id: 'c2',
        name: 'api',
        result: { message: 'old' },
        updateKind: { kind: 'semver' },
      } as any,
      'another failure',
    );
    expect(withKind.container.updateKind).toEqual({ kind: 'semver' });
  });

  test('buildFallbackContainerReport should not mutate the input container', () => {
    const sourceContainer = {
      id: 'c3',
      name: 'worker',
      result: { message: 'old' },
    } as any;

    const report = buildFallbackContainerReport(sourceContainer, 'processing failed');

    expect(report.container).not.toBe(sourceContainer);
    expect(sourceContainer.result).toEqual({ message: 'old' });
    expect(sourceContainer.error).toBeUndefined();
    expect(sourceContainer.updateAvailable).toBeUndefined();
  });

  test('getContainerName should only strip a leading slash', () => {
    expect(getContainerName({ Names: ['/service/api'] })).toBe('service/api');
    expect(getContainerName({ Names: ['service/api'] })).toBe('service/api');
  });

  test('getContainerName should return empty string for missing or empty Names', () => {
    expect(getContainerName({})).toBe('');
    expect(getContainerName({ Names: [] })).toBe('');
  });

  test('getContainerName should prefer non-alias name when Names contains both alias and canonical', () => {
    expect(
      getContainerName({
        Id: '8bf70beac570abcdef1234567890',
        Names: ['/8bf70beac570_termix', '/termix'],
      }),
    ).toBe('termix');
  });

  test('getContainerName should skip non-string entries when scanning multi-name aliases', () => {
    expect(
      getContainerName({
        Id: '8bf70beac570abcdef1234567890',
        Names: [123 as any, '/termix'],
      }),
    ).toBe('termix');
  });

  test('getContainerName should strip alias prefix from single-entry Names when ID matches', () => {
    expect(
      getContainerName({
        Id: '8bf70beac570abcdef1234567890',
        Names: ['/8bf70beac570_termix'],
      }),
    ).toBe('termix');
  });

  test('getContainerName should strip alias unconditionally even when container ID does not match', () => {
    expect(
      getContainerName({
        Id: 'aaaa00000000abcdef1234567890',
        Names: ['/8bf70beac570_termix'],
      }),
    ).toBe('termix');
  });

  test('getContainerName should strip alias unconditionally even when no container ID is available', () => {
    expect(getContainerName({ Names: ['/8bf70beac570_termix'] })).toBe('termix');
  });

  test('getContainerName should skip non-string entries in Names when finding canonical name', () => {
    expect(
      getContainerName({
        Id: '8bf70beac570abcdef1234567890',
        Names: [123 as any, '/termix'],
      }),
    ).toBe('termix');
  });

  test('getContainerName should not strip non-alias names that happen to contain underscores', () => {
    expect(
      getContainerName({
        Id: 'abcdef123456abcdef1234567890',
        Names: ['/my_app_container'],
      }),
    ).toBe('my_app_container');
  });

  describe('canonicalizeContainerName', () => {
    test('should strip alias prefix when container ID matches', () => {
      expect(canonicalizeContainerName('8bf70beac570_termix', '8bf70beac570abcdef1234567890')).toBe(
        'termix',
      );
    });

    test('should strip alias unconditionally even when container ID does not match', () => {
      expect(canonicalizeContainerName('8bf70beac570_termix', 'aaaa00000000abcdef1234567890')).toBe(
        'termix',
      );
    });

    test('should strip alias unconditionally even when no container ID provided', () => {
      expect(canonicalizeContainerName('8bf70beac570_termix', '')).toBe('termix');
    });

    test('should keep non-alias names unchanged', () => {
      expect(canonicalizeContainerName('termix', '8bf70beac570abcdef1234567890')).toBe('termix');
      expect(canonicalizeContainerName('my_app', 'abcdef123456abcdef1234567890')).toBe('my_app');
    });
  });

  describe('getRawContainerName', () => {
    test('should return raw name without canonicalization', () => {
      expect(getRawContainerName({ Names: ['/7ea6b8a42686_termix'] })).toBe('7ea6b8a42686_termix');
    });

    test('should return empty string for non-string first entry', () => {
      expect(getRawContainerName({ Names: [123 as any] })).toBe('');
    });

    test('should return empty string for missing Names', () => {
      expect(getRawContainerName({} as any)).toBe('');
    });
  });
});
