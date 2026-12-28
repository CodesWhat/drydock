import { BUNDLED_ICON_PROVIDERS, normalizeSlug, providerNames, providers } from './providers.js';

describe('icons/providers', () => {
  test('normalizes slug to lowercase and strips matching extension suffix', () => {
    expect(normalizeSlug('Docker.SVG', 'svg')).toBe('docker');
    expect(normalizeSlug('Docker.png', 'svg')).toBe('docker.png');
  });

  test('exposes expected provider names', () => {
    expect(providerNames).toEqual(['homarr', 'selfhst', 'simple']);
  });

  test('marks only selfhst provider as bundled by default', () => {
    expect(BUNDLED_ICON_PROVIDERS.has('selfhst')).toBe(true);
    expect(BUNDLED_ICON_PROVIDERS.has('simple')).toBe(false);
  });

  test('pins every runtime icon URL to an immutable upstream revision', () => {
    expect(providers.homarr.url('sqlite')).toBe(
      'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@a3b1928ca23eb004d33577c7473474aeb0d58bef/png/sqlite.png',
    );
    expect(providers.selfhst.url('mailrise')).toBe(
      'https://cdn.jsdelivr.net/gh/selfhst/icons@16e26c975c6c7f7ef8ac225272d755de9cac0238/png/mailrise.png',
    );
    expect(providers.simple.url('docker')).toBe(
      'https://cdn.jsdelivr.net/npm/simple-icons@16.21.0/icons/docker.svg',
    );

    expect(Object.values(providers).map((provider) => provider.url('docker'))).not.toContainEqual(
      expect.stringContaining('@latest'),
    );
  });
});
