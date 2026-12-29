import { describe, expect, test, vi } from 'vitest';

import log from '../../../log/index.js';
import type { ContainerImage } from '../../../model/container.js';
import {
  canonicalizeContainerName,
  getContainerConfigValue,
  getContainerName,
  getFirstConfigBoolean,
  getFirstConfigNumber,
  getFirstConfigString,
  getImageForRegistryLookup,
  getImageReferenceCandidates,
  getImageReferenceCandidatesFromParsedImage,
  getImageReferenceCandidatesFromPattern,
  getImgsetSpecificity,
  getResolvedImgsetConfiguration,
  getSemverTagFromInspectPath,
  getStillInWatchScopeContainerIds,
  normalizeConfigNumberValue,
  shouldUpdateDisplayNameFromContainerName,
  WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES,
} from './docker-helpers.js';

function setNested(target: Record<string, unknown>, path: string, value: unknown) {
  const segments = path.split('.');
  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
}

describe('docker-helpers mutation hardening', () => {
  describe('recreate alias handling', () => {
    test('an alias pattern is only recognised at the start of the name', () => {
      expect(canonicalizeContainerName('prefixabcdef123456_termix')).toBe(
        'prefixabcdef123456_termix',
      );
      expect(getContainerName({ Names: ['/prefixabcdef123456_termix'] })).toBe(
        'prefixabcdef123456_termix',
      );
    });

    test('an alias pattern must run to the end of the name', () => {
      expect(canonicalizeContainerName('abcdef123456_term\nix')).toBe('abcdef123456_term\nix');
    });

    test('a real alias still strips its prefix', () => {
      expect(canonicalizeContainerName('abcdef123456_termix')).toBe('termix');
      expect(getContainerName({ Names: ['/abcdef123456_termix'] })).toBe('termix');
    });

    test('only a leading slash is stripped when preferring the non-alias name', () => {
      expect(getContainerName({ Names: ['a/b', '/abcdef123456_x'] })).toBe('a/b');
      expect(getContainerName({ Names: ['/abcdef123456_x', '/x'] })).toBe('x');
    });
  });

  describe('config value lookup', () => {
    test('null and non-record values yield undefined instead of throwing', () => {
      expect(getFirstConfigString(null, ['a'])).toBeUndefined();
      expect(getFirstConfigString({ a: null }, ['a.b'])).toBeUndefined();
      expect(getFirstConfigString({ a: 'text' }, ['a.b'])).toBeUndefined();
      expect(getFirstConfigBoolean(null, ['a'])).toBeUndefined();
      expect(getFirstConfigNumber(null, ['a'])).toBeUndefined();
    });

    test('empty path segments are ignored', () => {
      expect(getFirstConfigString({ a: { b: 'x' } }, ['a..b'])).toBe('x');
      expect(getFirstConfigString({ a: { b: 'x' } }, ['.a.b.'])).toBe('x');
    });

    test('a whitespace-only string is skipped in favour of the next path', () => {
      expect(getFirstConfigString({ a: '   ', b: 'x' }, ['a', 'b'])).toBe('x');
      expect(getFirstConfigString({ a: '   ' }, ['a'])).toBeUndefined();
      expect(getFirstConfigString({ a: '  padded  ' }, ['a'])).toBe('padded');
    });

    test('boolean lookup falls through unset paths to the first configured one', () => {
      expect(getFirstConfigBoolean({ b: true }, ['a', 'b'])).toBe(true);
      expect(getFirstConfigBoolean({ a: 'nope', b: 'FALSE' }, ['a', 'b'])).toBe(false);
      expect(getFirstConfigBoolean({}, ['a'])).toBeUndefined();
    });

    test('number lookup falls through unset paths to the first configured one', () => {
      expect(getFirstConfigNumber({ b: '42' }, ['a', 'b'])).toBe(42);
      expect(getFirstConfigNumber({ a: 0, b: 5 }, ['a', 'b'])).toBe(0);
    });

    test('number normalisation rejects non-finite numbers and blank strings', () => {
      expect(normalizeConfigNumberValue(Number.NaN)).toBeUndefined();
      expect(normalizeConfigNumberValue(Number.POSITIVE_INFINITY)).toBeUndefined();
      expect(normalizeConfigNumberValue('   ')).toBeUndefined();
      expect(normalizeConfigNumberValue('')).toBeUndefined();
      expect(normalizeConfigNumberValue('abc')).toBeUndefined();
      expect(normalizeConfigNumberValue(undefined)).toBeUndefined();
      expect(normalizeConfigNumberValue(null)).toBeUndefined();
      expect(normalizeConfigNumberValue({})).toBeUndefined();
      expect(normalizeConfigNumberValue(7)).toBe(7);
      expect(normalizeConfigNumberValue(' 8 ')).toBe(8);
    });

    test('label values win over imgset values only when non-blank', () => {
      expect(getContainerConfigValue('  label  ', 'imgset')).toBe('label');
      expect(getContainerConfigValue('   ', 'imgset')).toBe('imgset');
      expect(getContainerConfigValue(undefined, undefined)).toBeUndefined();
    });
  });

  describe('getStillInWatchScopeContainerIds', () => {
    const storeContainer = (id: unknown) => ({ id }) as never;

    test('an empty-string id in the raw list does not mark the store container out of scope', () => {
      const result = getStillInWatchScopeContainerIds([{ Id: '' }], [], [storeContainer('')]);
      expect([...result]).toEqual(['']);
    });

    test('non-string ids are ignored on both sides', () => {
      const result = getStillInWatchScopeContainerIds(
        [{ Id: 5 }, { Id: undefined }, { Id: 'raw-only' }, {}],
        [{ Id: 'kept' }, { Id: null }],
        [storeContainer('kept'), storeContainer('raw-only'), storeContainer('absent')],
      );
      expect([...result].sort()).toEqual(['absent', 'kept']);
    });

    test('store containers without a string id are never reported', () => {
      const result = getStillInWatchScopeContainerIds(
        [],
        [],
        [storeContainer(undefined), storeContainer(5), storeContainer('a')],
      );
      expect([...result]).toEqual(['a']);
    });

    test('only containers listed by Docker but filtered out are out of scope', () => {
      const result = getStillInWatchScopeContainerIds(
        [{ Id: 'listed-kept' }, { Id: 'listed-dropped' }],
        [{ Id: 'listed-kept' }],
        [
          storeContainer('listed-kept'),
          storeContainer('listed-dropped'),
          storeContainer('stopped'),
        ],
      );
      expect([...result].sort()).toEqual(['listed-kept', 'stopped']);
    });
  });

  describe('image reference candidates', () => {
    test('a missing or blank path yields no candidates', () => {
      expect(getImageReferenceCandidates(undefined)).toEqual([]);
      expect(getImageReferenceCandidates('   ', 'ghcr.io')).toEqual([]);
    });

    test('docker hub aliases are generated in a stable order without a domain', () => {
      expect(getImageReferenceCandidates('Team/Svc')).toEqual([
        'team/svc',
        'docker.io/team/svc',
        'registry-1.docker.io/team/svc',
      ]);
    });

    test('the library prefix is stripped and a domain adds two candidates', () => {
      expect(getImageReferenceCandidates('library/nginx', 'GHCR.io')).toEqual([
        'library/nginx',
        'nginx',
        'docker.io/library/nginx',
        'docker.io/nginx',
        'registry-1.docker.io/library/nginx',
        'registry-1.docker.io/nginx',
        'ghcr.io/library/nginx',
        'ghcr.io/nginx',
      ]);
    });

    test('a bare library prefix never yields an empty candidate', () => {
      expect(getImageReferenceCandidates('library/')).toEqual([
        'library/',
        'docker.io/library/',
        'docker.io/',
        'registry-1.docker.io/library/',
        'registry-1.docker.io/',
      ]);
    });

    test('parsed images tolerate a missing object', () => {
      expect(getImageReferenceCandidatesFromParsedImage(undefined as never)).toEqual([]);
      expect(getImageReferenceCandidatesFromParsedImage(null as never)).toEqual([]);
      expect(
        getImageReferenceCandidatesFromParsedImage({ path: 'a/b', domain: 'ghcr.io' }),
      ).toContain('ghcr.io/a/b');
    });

    test('pattern candidates come from the parsed pattern', () => {
      expect(getImageReferenceCandidatesFromPattern('  GHCR.io/Foo/Bar  ')).toEqual(
        getImageReferenceCandidates('foo/bar', 'ghcr.io'),
      );
      expect(getImageReferenceCandidatesFromPattern('   ')).toEqual([]);
    });
  });

  describe('getImgsetSpecificity', () => {
    test('requires only some pattern candidates to match the image', () => {
      // The image has no registry domain, so ghcr.io/foo/bar is a candidate of the
      // pattern but not of the image; the remaining candidates still match.
      expect(getImgsetSpecificity('ghcr.io/foo/bar', { path: 'foo/bar' })).toBe(
        'registry-1.docker.io/foo/bar'.length,
      );
    });

    test('returns -1 for blank patterns, unusable images and non-matches', () => {
      expect(getImgsetSpecificity('   ', { path: 'foo/bar' })).toBe(-1);
      expect(getImgsetSpecificity('foo/bar', {})).toBe(-1);
      expect(getImgsetSpecificity('foo/bar', { path: 'other/image' })).toBe(-1);
    });

    test('a pattern with a matching domain scores its longest candidate', () => {
      expect(getImgsetSpecificity('ghcr.io/foo/bar', { path: 'foo/bar', domain: 'ghcr.io' })).toBe(
        'registry-1.docker.io/foo/bar'.length,
      );
    });
  });

  describe('getResolvedImgsetConfiguration', () => {
    const stringFields: [string, string[]][] = [
      ['includeTags', ['tag.include', 'includeTags', 'include']],
      ['excludeTags', ['tag.exclude', 'excludeTags', 'exclude']],
      ['transformTags', ['tag.transform', 'transformTags', 'transform']],
      ['tagFamily', ['tag.family']],
      ['tagCeiling', ['tag.ceiling']],
      ['tagStops', ['tag.stops']],
      ['linkTemplate', ['link.template', 'linkTemplate']],
      ['displayName', ['display.name', 'displayName']],
      ['displayIcon', ['display.icon', 'displayIcon']],
      ['triggerInclude', ['trigger.include', 'triggerInclude']],
      ['triggerExclude', ['trigger.exclude', 'triggerExclude']],
      ['registryLookupImage', ['registry.lookup.image', 'registryLookupImage', 'lookupImage']],
      ['registryLookupUrl', ['registry.lookup.url', 'registryLookupUrl', 'lookupUrl']],
      ['watchDigest', ['watch.digest', 'watchDigest']],
      ['inspectTagPath', ['inspect.tag.path', 'inspectTagPath']],
    ];

    const cases = stringFields.flatMap(([field, aliases]) =>
      aliases.map((alias) => [field, alias] as const),
    );

    test.each(cases)('%s is read from the %s key', (field, alias) => {
      const configuration: Record<string, unknown> = {};
      setNested(configuration, alias, `value-for-${alias}`);

      const resolved = getResolvedImgsetConfiguration('img', configuration) as unknown as Record<
        string,
        unknown
      >;

      expect(resolved.name).toBe('img');
      expect(resolved[field]).toBe(`value-for-${alias}`);
      for (const [otherField] of stringFields) {
        if (otherField !== field) {
          expect(resolved[otherField], otherField).toBeUndefined();
        }
      }
      expect(resolved.tagPinInfo).toBeUndefined();
    });

    test('tag pin info reads a boolean or boolean string', () => {
      expect(
        getResolvedImgsetConfiguration('img', { tag: { pin: { info: true } } }).tagPinInfo,
      ).toBe(true);
      expect(
        getResolvedImgsetConfiguration('img', { tag: { pin: { info: 'false' } } }).tagPinInfo,
      ).toBe(false);
    });
  });

  describe('getSemverTagFromInspectPath', () => {
    test('an undefined inspect value returns undefined before any transform runs', () => {
      expect(
        getSemverTagFromInspectPath({ Config: { v: undefined } }, 'Config/v', 'undefined => 1.2.3'),
      ).toBeUndefined();
    });

    test('a null inspect value returns undefined before any transform runs', () => {
      expect(
        getSemverTagFromInspectPath({ Config: { v: null } }, 'Config/v', 'null => 2.0.0'),
      ).toBeUndefined();
    });

    test('an empty inspect value returns undefined before any transform runs', () => {
      expect(getSemverTagFromInspectPath({ v: '' }, 'v', '^$ => 3.0.0')).toBeUndefined();
    });

    test('a whitespace-only inspect value is trimmed to empty and rejected', () => {
      expect(getSemverTagFromInspectPath({ v: '   ' }, 'v', '^\\s*$ => 4.0.0')).toBeUndefined();
    });

    test('the inspect value is trimmed before the transform runs', () => {
      expect(getSemverTagFromInspectPath({ v: ' 1.2.3 ' }, 'v', '^1\\.2\\.3$ => 9.9.9')).toBe(
        '9.9.9',
      );
    });

    test('non-numeric inspect values are stringified', () => {
      expect(getSemverTagFromInspectPath({ v: 5 }, 'v', '^5$ => 6.0.0')).toBe('6.0.0');
    });

    test('a value that is not semver yields undefined without throwing', () => {
      expect(getSemverTagFromInspectPath({ v: 'latest' }, 'v', '')).toBeUndefined();
    });

    test('a semver value is returned as its version', () => {
      expect(getSemverTagFromInspectPath({ v: 'v1.4.2' }, 'v', '')).toBe('1.4.2');
    });
  });

  describe('shouldUpdateDisplayNameFromContainerName', () => {
    test('requires a new, different name and a display name that tracked the old one', () => {
      expect(shouldUpdateDisplayNameFromContainerName('new', 'old', undefined)).toBe(true);
      expect(shouldUpdateDisplayNameFromContainerName('new', 'old', '')).toBe(true);
      expect(shouldUpdateDisplayNameFromContainerName('new', 'old', 'old')).toBe(true);
      expect(shouldUpdateDisplayNameFromContainerName('new', 'old', 'Custom')).toBe(false);
      expect(shouldUpdateDisplayNameFromContainerName('', 'old', undefined)).toBe(false);
      expect(shouldUpdateDisplayNameFromContainerName('same', 'same', undefined)).toBe(false);
    });
  });

  describe('getImageForRegistryLookup', () => {
    function image(lookupImage?: string, lookupUrl?: string): ContainerImage {
      return {
        id: 'img-1',
        registry: { name: 'hub', url: 'registry-1.docker.io', lookupImage, lookupUrl },
        name: 'library/nginx',
        tag: { value: '1', semver: true },
        digest: { watch: false },
        architecture: 'amd64',
        os: 'linux',
      } as ContainerImage;
    }

    test('only a leading http(s) scheme is treated as a legacy registry url', () => {
      // new URL() accepts this as an opaque "foo:" URL with an empty hostname, so an
      // unanchored scheme match would blank the registry url.
      const input = image('foo:https://host');
      const result = getImageForRegistryLookup(input);
      expect(result.registry.url).toBe('registry-1.docker.io');
    });

    test('a legacy registry url keeps only its hostname', () => {
      const result = getImageForRegistryLookup(image('HTTPS://Registry.Example.com:5000/v2/'));
      expect(result.registry.url).toBe('registry.example.com');
      expect(result.name).toBe('library/nginx');
    });

    describe('bare lookup values', () => {
      const fakeDigest = `sha256:${'ab'.repeat(32)}`;

      test.each(['telegraf', 'telegraf:1.39.3-alpine', `telegraf@${fakeDigest}`])(
        '%s resolves to the Docker Hub library image',
        (value) => {
          const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
          const result = getImageForRegistryLookup(image(value));
          expect(result.registry.url).toBe('registry-1.docker.io');
          expect(result.name).toBe('library/telegraf');
          warnSpy.mockRestore();
        },
      );

      test('a tag or digest in the lookup value warns once per image and value', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const tagged = `redis:7.2-warn-once`;
        getImageForRegistryLookup(image(tagged));
        getImageForRegistryLookup(image(tagged));
        getImageForRegistryLookup(image(`redis@${fakeDigest}`));
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy.mock.calls[0][0]).toContain('is ignored');
        warnSpy.mockRestore();
      });

      test('the warned set is bounded and forgets the least recently warned value', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const lookup = (n: number) => getImageForRegistryLookup(image(`redis:bound-${n}`));
        for (let n = 0; n < WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES + 1; n += 1) {
          lookup(n);
        }
        expect(warnSpy).toHaveBeenCalledTimes(WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES + 1);

        // The newest value is still remembered, the oldest was dropped and warns again.
        lookup(WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES);
        expect(warnSpy).toHaveBeenCalledTimes(WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES + 1);
        lookup(0);
        expect(warnSpy).toHaveBeenCalledTimes(WARNED_LOOKUP_IMAGE_TAGS_MAX_ENTRIES + 2);
        warnSpy.mockRestore();
      });

      test.each([
        ['ghcr.io', false],
        ['ghcr.io:5000', false],
        ['ghcr.io:50', false],
        ['ghcr.io:a5000', true],
        ['ghcr.io:5000a', true],
        ['ghcr.io:v2', true],
        [`ghcr.io@sha256:${'cd'.repeat(32)}`, true],
      ])('a bare registry host %s warns about an ignored tag: %s', (value, warns) => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const result = getImageForRegistryLookup(image(value));
        expect(result.name).toBe('library/nginx');
        expect(warnSpy).toHaveBeenCalledTimes(warns ? 1 : 0);
        warnSpy.mockRestore();
      });

      test('a slash-containing value with a dot after the slash is not a bare registry host', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const result = getImageForRegistryLookup(image('team/svc.v2'));
        expect(result.name).toBe('team/svc.v2');
        warnSpy.mockRestore();
      });

      test('the ignored tag warning names the lookup value and the image', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        getImageForRegistryLookup(image('redis:7.2-warn-text'));
        expect(warnSpy).toHaveBeenCalledWith(
          'The tag or digest in dd.registry.lookup.image "redis:7.2-warn-text" for image library/nginx is ignored. Only the registry and image name are used.',
        );
        warnSpy.mockRestore();
      });

      test('an untagged bare name does not warn', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        getImageForRegistryLookup(image('busybox'));
        expect(warnSpy).not.toHaveBeenCalled();
        warnSpy.mockRestore();
      });

      test('a slash-containing value with a tag still ignores it and warns', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const result = getImageForRegistryLookup(image('ghcr.io/team/svc:2.0.0-slash'));
        expect(result.registry.url).toBe('ghcr.io');
        expect(result.name).toBe('team/svc');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        warnSpy.mockRestore();
      });

      test.each([
        ['ghcr.io', 'ghcr.io'],
        ['registry.example.com:5000', 'registry.example.com'],
        ['localhost', 'localhost'],
        ['localhost:5000', 'localhost'],
      ])('%s stays a hostname-only lookup', (value, url) => {
        const input = image(value);
        const result = getImageForRegistryLookup(input);
        expect(result.registry.url).toBe(url);
        expect(result.name).toBe('library/nginx');
      });

      test.each([
        ['postgres:16', 'library/postgres'],
        ['node:22', 'library/node'],
        ['myregistry:5000', 'library/myregistry'],
      ])('%s is a Docker Hub image, not host:port', (value, name) => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const result = getImageForRegistryLookup(image(value));
        expect(result.registry.url).toBe('registry-1.docker.io');
        expect(result.name).toBe(name);
        warnSpy.mockRestore();
      });

      test('numeric-tag Hub images warn once about the ignored tag', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const first = getImageForRegistryLookup(image('redis:7'));
        getImageForRegistryLookup(image('redis:7'));
        expect(first.registry.url).toBe('registry-1.docker.io');
        expect(first.name).toBe('library/redis');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toContain('is ignored');
        warnSpy.mockRestore();
      });

      // isDockerHostSegment calls an uppercase segment a host, the old bare-host check did not.
      // The reference parser rejects uppercase before either runs, so such a value is an invalid
      // lookup and leaves the image as it was, never a Docker Hub name or a registry host.
      test.each(['Localhost:5000', 'LOCALHOST', 'MyRegistry:5000', 'GHCR.IO'])(
        'an uppercase %s is an invalid lookup and leaves the image unchanged',
        (value) => {
          const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
          const input = image(value);
          expect(getImageForRegistryLookup(input)).toBe(input);
          expect(warnSpy).not.toHaveBeenCalled();
          warnSpy.mockRestore();
        },
      );

      test('a port on an undotted host with an image path stays a registry form', () => {
        const result = getImageForRegistryLookup(image('myregistry:5000/team/service'));
        expect(result.registry.url).toBe('myregistry:5000');
        expect(result.name).toBe('team/service');
      });

      test('a dotted host pinned by digest classifies like the bare host', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const pinned = getImageForRegistryLookup(image(`mirror.azurecr.io@${fakeDigest}`));
        const plain = getImageForRegistryLookup(image('mirror.azurecr.io'));
        expect(pinned.registry.url).toBe('mirror.azurecr.io');
        expect(pinned.registry.url).toBe(plain.registry.url);
        expect(pinned.name).toBe(plain.name);
        warnSpy.mockRestore();
      });

      test('a dotted host pinned by an all-digit digest still warns about the ignored digest', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const digits = `sha256:${'1'.repeat(64)}`;
        const result = getImageForRegistryLookup(image(`mirror.azurecr.io@${digits}`));
        expect(result.registry.url).toBe('mirror.azurecr.io');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toContain('is ignored');
        warnSpy.mockRestore();
      });

      test('a dotted host with a non-numeric suffix is a hostname and warns once', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
        const first = getImageForRegistryLookup(image('mirror.azurecr.io:stable'));
        getImageForRegistryLookup(image('mirror.azurecr.io:stable'));
        expect(first.registry.url).toBe('mirror.azurecr.io');
        expect(first.name).toBe('library/nginx');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toContain('is ignored');
        warnSpy.mockRestore();
      });

      test('registry-qualified and url values are unchanged', () => {
        const qualified = getImageForRegistryLookup(image('lscr.io/linuxserver/x'));
        expect(qualified.registry.url).toBe('lscr.io');
        expect(qualified.name).toBe('linuxserver/x');
        const url = getImageForRegistryLookup(image('https://mirror.example.com/v2/'));
        expect(url.registry.url).toBe('mirror.example.com');
        expect(url.name).toBe('library/nginx');
      });
    });

    test('a lookup url is used when no lookup image is set', () => {
      expect(getImageForRegistryLookup(image(undefined, 'http://mirror.local')).registry.url).toBe(
        'mirror.local',
      );
    });

    test('a blank lookup leaves the image untouched', () => {
      const input = image('   ');
      expect(getImageForRegistryLookup(input)).toBe(input);
    });
  });
});
