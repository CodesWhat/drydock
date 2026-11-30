import {
  computeChannelRetentionNeeds,
  deriveChannelKey,
  resolveChannelEntryCap,
  resolveChannelRetentionMs,
} from './channel-key.js';
import { MS_PER_DAY } from './maturity-policy.js';

const BASE = {
  registryUrl: 'https://registry-1.docker.io/v2',
  name: 'tautulli/tautulli',
  tag: 'beta',
  os: 'linux',
  architecture: 'amd64',
};

describe('model/channel-key', () => {
  describe('deriveChannelKey', () => {
    test('builds the key from registry host, image, raw tag and platform', () => {
      expect(deriveChannelKey(BASE)).toBe(
        'registry-1.docker.io/tautulli/tautulli:beta|linux/amd64',
      );
    });

    test('collapses registry spellings and case into one channel', () => {
      const key = deriveChannelKey(BASE);
      expect(deriveChannelKey({ ...BASE, registryUrl: 'registry-1.docker.io' })).toBe(key);
      expect(deriveChannelKey({ ...BASE, registryUrl: 'HTTP://Registry-1.Docker.io/v2/' })).toBe(
        key,
      );
      expect(deriveChannelKey({ ...BASE, name: '/Tautulli/Tautulli/' })).toBe(key);
    });

    test('treats every Docker Hub spelling as one registry and files official images under library/', () => {
      const official = deriveChannelKey({
        ...BASE,
        name: 'transmission',
        registryUrl: 'docker.io',
      });
      expect(official).toBe('registry-1.docker.io/library/transmission:beta|linux/amd64');
      expect(
        deriveChannelKey({ ...BASE, name: 'library/transmission', registryUrl: 'index.docker.io' }),
      ).toBe(official);
      expect(
        deriveChannelKey({
          ...BASE,
          name: 'transmission',
          registryUrl: 'https://registry.hub.docker.com',
        }),
      ).toBe(official);
    });

    test('does not add library/ outside Docker Hub', () => {
      expect(deriveChannelKey({ ...BASE, name: 'transmission', registryUrl: 'ghcr.io' })).toBe(
        'ghcr.io/transmission:beta|linux/amd64',
      );
    });

    test('keeps the tag case, because a registry tag is case-sensitive', () => {
      expect(deriveChannelKey({ ...BASE, tag: 'Beta' })).not.toBe(deriveChannelKey(BASE));
    });

    test('splits channels by platform and variant', () => {
      const amd = deriveChannelKey(BASE);
      const arm = deriveChannelKey({ ...BASE, architecture: 'arm64' });
      const armV8 = deriveChannelKey({ ...BASE, architecture: 'arm64', variant: 'V8' });
      expect(new Set([amd, arm, armV8]).size).toBe(3);
      expect(armV8).toBe('registry-1.docker.io/tautulli/tautulli:beta|linux/arm64/v8');
    });

    test('names a missing platform part unknown instead of failing', () => {
      expect(deriveChannelKey({ ...BASE, os: undefined, architecture: '  ' })).toBe(
        'registry-1.docker.io/tautulli/tautulli:beta|unknown/unknown',
      );
    });

    test('is not a channel without a registry, a name or a floating tag', () => {
      expect(deriveChannelKey({ ...BASE, registryUrl: ' ' })).toBeUndefined();
      expect(deriveChannelKey({ ...BASE, name: '/' })).toBeUndefined();
      expect(deriveChannelKey({ ...BASE, tag: '' })).toBeUndefined();
      expect(deriveChannelKey({ ...BASE, tag: 'unknown' })).toBeUndefined();
      expect(deriveChannelKey({ ...BASE, tag: 'sha256:abc' })).toBeUndefined();
    });
  });

  describe('retention helpers', () => {
    test('a policy needs twice its release count plus four entries, capped at 64', () => {
      expect(
        computeChannelRetentionNeeds({ skipReleases: 3, minAgeDays: 7, fallbackDays: 0 }),
      ).toEqual({
        needsEntries: 10,
        needsDays: 37,
      });
      expect(
        computeChannelRetentionNeeds({ skipReleases: 100, minAgeDays: 7, fallbackDays: 365 }),
      ).toEqual({ needsEntries: 64, needsDays: 395 });
    });

    test('the entry cap has a floor of 16 and a ceiling of 64', () => {
      expect(resolveChannelEntryCap(0)).toBe(16);
      expect(resolveChannelEntryCap(30)).toBe(30);
      expect(resolveChannelEntryCap(500)).toBe(64);
    });

    test('the age cap never goes under 90 days', () => {
      expect(resolveChannelRetentionMs(0)).toBe(90 * MS_PER_DAY);
      expect(resolveChannelRetentionMs(395)).toBe(395 * MS_PER_DAY);
    });
  });
});
