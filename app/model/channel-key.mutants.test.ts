import { deriveChannelKey } from './channel-key.js';

const base = { name: 'team/app', tag: 'latest', os: 'linux', architecture: 'amd64' };

describe('deriveChannelKey registry host normalisation', () => {
  test('strips an http and an https scheme, case-insensitively', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'https://ghcr.io' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'http://ghcr.io' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'HTTPS://ghcr.io' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('only strips a scheme at the start', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'proxy.example/https://ghcr.io' })).toBe(
      'proxy.example/https://ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('strips a trailing /v2 and /v2/ only at the end, case-insensitively', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io/v2' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io/v2/' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'https://GHCR.io/V2/' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io/v2/mirror' })).toBe(
      'ghcr.io/v2/mirror/team/app:latest|linux/amd64',
    );
  });

  test('strips every trailing slash but keeps inner ones', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io///' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'registry.example/path/' })).toBe(
      'registry.example/path/team/app:latest|linux/amd64',
    );
  });

  test('trims whitespace around the url', () => {
    expect(deriveChannelKey({ ...base, registryUrl: '  ghcr.io  ' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('lower-cases the host', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'GHCR.IO' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('has no key for an empty host, including one that is only a scheme or slashes', () => {
    expect(deriveChannelKey({ ...base, registryUrl: '' })).toBeUndefined();
    expect(deriveChannelKey({ ...base, registryUrl: 'https://' })).toBeUndefined();
    expect(deriveChannelKey({ ...base, registryUrl: '/' })).toBeUndefined();
    expect(deriveChannelKey({ ...base, registryUrl: '/v2' })).toBeUndefined();
  });

  test.each([
    'docker.io',
    'index.docker.io',
    'registry.hub.docker.com',
    'registry-1.docker.io',
    'https://index.docker.io/v2/',
  ])('folds the Docker Hub alias %s into one canonical host', (registryUrl) => {
    expect(deriveChannelKey({ ...base, registryUrl, name: 'nginx' })).toBe(
      'registry-1.docker.io/library/nginx:latest|linux/amd64',
    );
  });
});

describe('deriveChannelKey name normalisation', () => {
  test('strips leading and trailing slashes of any count', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: '/team/app' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: 'team/app/' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: '///team/app///' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('keeps inner slashes', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: 'a//b' })).toBe(
      'ghcr.io/a//b:latest|linux/amd64',
    );
  });

  test('trims and lower-cases the name', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: '  Team/App ' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });

  test('has no key for a name that is empty or only slashes', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: '' })).toBeUndefined();
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: '//' })).toBeUndefined();
  });

  test('files a single-segment Hub name under library/ and leaves namespaced names alone', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'docker.io', name: 'Nginx' })).toBe(
      'registry-1.docker.io/library/nginx:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'docker.io', name: 'grafana/grafana' })).toBe(
      'registry-1.docker.io/grafana/grafana:latest|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', name: 'nginx' })).toBe(
      'ghcr.io/nginx:latest|linux/amd64',
    );
  });
});

describe('deriveChannelKey tag and platform', () => {
  test('has no key for empty, whitespace, unknown or digest tags', () => {
    for (const tag of ['', '   ', 'unknown', 'sha256:abc']) {
      expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', tag })).toBeUndefined();
    }
  });

  test('keeps a tag that merely contains unknown or sha256', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', tag: 'unknown-1' })).toBe(
      'ghcr.io/team/app:unknown-1|linux/amd64',
    );
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', tag: 'x-sha256:abc' })).toBe(
      'ghcr.io/team/app:x-sha256:abc|linux/amd64',
    );
  });

  test('trims the tag but keeps its case', () => {
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', tag: ' Edge ' })).toBe(
      'ghcr.io/team/app:Edge|linux/amd64',
    );
  });

  test('uses unknown for a missing or blank platform part and appends a variant', () => {
    expect(deriveChannelKey({ registryUrl: 'ghcr.io', name: 'team/app', tag: 'latest' })).toBe(
      'ghcr.io/team/app:latest|unknown/unknown',
    );
    expect(
      deriveChannelKey({
        registryUrl: 'ghcr.io',
        name: 'team/app',
        tag: 'latest',
        os: '  ',
        architecture: ' ARM ',
        variant: ' V7 ',
      }),
    ).toBe('ghcr.io/team/app:latest|unknown/arm/v7');
    expect(deriveChannelKey({ ...base, registryUrl: 'ghcr.io', variant: '  ' })).toBe(
      'ghcr.io/team/app:latest|linux/amd64',
    );
  });
});
