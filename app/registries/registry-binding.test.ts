import {
  getPullAuthForReference,
  getPullAuthIfServed,
  getReferenceAuthority,
  referenceTargetsRegistry,
  registryComponentServesImage,
} from './registry-binding.js';

describe('registry-binding', () => {
  describe('getReferenceAuthority', () => {
    test.each([
      ['nginx:1.0', 'docker.io'],
      ['library/nginx:1.0', 'docker.io'],
      ['user/app@sha256:abc', 'docker.io'],
      ['ghcr.io/org/app:1.0', 'ghcr.io'],
      ['GHCR.io/org/app:1.0', 'ghcr.io'],
      ['registry.local:5000/app:1.0', 'registry.local:5000'],
      ['localhost/app:1.0', 'localhost'],
      ['evil.example.com/x:1.0', 'evil.example.com'],
      ['docker.io/evil.example.com/x:1.0', 'docker.io'],
      ['LOCALHOST/x:1', 'localhost'],
      ['Evilhost/x:1', 'evilhost'],
      ['MyRegistry/app:1', 'myregistry'],
    ])('%s -> %s', (reference, expected) => {
      expect(getReferenceAuthority(reference)).toBe(expected);
    });
  });

  describe('referenceTargetsRegistry', () => {
    test('treats the Docker Hub host aliases as one authority', () => {
      expect(referenceTargetsRegistry('nginx:1.0', 'https://registry-1.docker.io/v2')).toBe(true);
      expect(referenceTargetsRegistry('nginx:1.0', 'docker.io')).toBe(true);
      expect(referenceTargetsRegistry('index.docker.io/nginx:1.0', 'docker.io')).toBe(true);
    });

    test('treats an empty registry url as Docker Hub', () => {
      expect(referenceTargetsRegistry('nginx:1.0', '')).toBe(true);
      expect(referenceTargetsRegistry('ghcr.io/org/app:1.0', '')).toBe(false);
    });

    test('rejects a reference whose host is not the registry url host', () => {
      expect(referenceTargetsRegistry('evil.example.com/x:1.0', 'docker.io')).toBe(false);
      expect(referenceTargetsRegistry('evil.example.com/x:1.0', 'https://docker.io/v2')).toBe(
        false,
      );
      expect(referenceTargetsRegistry('ghcr.io/org/app:1.0', 'https://ghcr.io/v2')).toBe(true);
      expect(referenceTargetsRegistry('ghcr.io:444/org/app:1.0', 'https://ghcr.io/v2')).toBe(false);
    });
  });

  describe('referenceTargetsRegistry host rules', () => {
    test('treats an uppercase first segment as a host like Docker does', () => {
      expect(referenceTargetsRegistry('LOCALHOST/x:1', 'https://registry-1.docker.io/v2')).toBe(
        false,
      );
      expect(referenceTargetsRegistry('Evilhost/x:1', '')).toBe(false);
      expect(referenceTargetsRegistry('MyRegistry/app:1', 'https://myregistry/v2')).toBe(true);
    });

    test('ignores an explicit default port on either side', () => {
      expect(
        referenceTargetsRegistry('myreg.example.com:443/app:1', 'https://myreg.example.com:443/v2'),
      ).toBe(true);
      expect(
        referenceTargetsRegistry('myreg.example.com:443/app:1', 'https://myreg.example.com/v2'),
      ).toBe(true);
      expect(
        referenceTargetsRegistry('myreg.example.com/app:1', 'https://myreg.example.com:443/v2'),
      ).toBe(true);
      expect(
        referenceTargetsRegistry('myreg.example.com:80/app:1', 'http://myreg.example.com:80/v2'),
      ).toBe(true);
    });

    test('keeps a non-default port significant', () => {
      expect(
        referenceTargetsRegistry('myreg.example.com:5000/app:1', 'https://myreg.example.com/v2'),
      ).toBe(false);
      expect(
        referenceTargetsRegistry('myreg.example.com:80/app:1', 'https://myreg.example.com/v2'),
      ).toBe(false);
      expect(
        referenceTargetsRegistry('myreg.example.com/app:1', 'https://myreg.example.com:5000/v2'),
      ).toBe(false);
    });
  });

  describe('getPullAuthIfServed', () => {
    const image = { registry: { name: 'x', url: 'https://ghcr.io/v2' } } as never;
    const credential = { username: 'u', password: 'p' };

    test('names the stored registry url so the registry can bind its credential to it', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      await getPullAuthIfServed({ match: () => true, getAuthPull }, image);
      await getPullAuthForReference({ getAuthPull }, image, 'ghcr.io/org/app:1.0');
      expect(getAuthPull).toHaveBeenNthCalledWith(1, { registryUrl: 'https://ghcr.io/v2' });
      expect(getAuthPull).toHaveBeenNthCalledWith(2, { registryUrl: 'https://ghcr.io/v2' });
    });

    test('hands over the credential when the component serves the image', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      await expect(getPullAuthIfServed({ match: () => true, getAuthPull }, image)).resolves.toBe(
        credential,
      );
    });

    test('withholds the credential when the component does not serve the image', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      const onWithheld = vi.fn();
      await expect(
        getPullAuthIfServed({ match: () => false, getAuthPull }, image, onWithheld),
      ).resolves.toBeUndefined();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(onWithheld).toHaveBeenCalledOnce();
    });

    test('withholds the credential when the pulled reference lands on another host', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      const onWithheld = vi.fn();
      await expect(
        getPullAuthIfServed(
          { match: () => true, getAuthPull },
          image,
          onWithheld,
          'old.example.com/app:1@sha256:abc',
        ),
      ).resolves.toBeUndefined();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(onWithheld).toHaveBeenCalledOnce();
    });

    test('hands over the credential when the pulled reference stays on the registry host', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      await expect(
        getPullAuthIfServed({ match: () => true, getAuthPull }, image, undefined, 'ghcr.io/o/a:1'),
      ).resolves.toBe(credential);
    });
  });

  describe('getPullAuthForReference', () => {
    const image = { registry: { name: 'x', url: 'https://ghcr.io/v2' } } as never;
    const credential = { username: 'u', password: 'p' };

    test('skips the match check and only binds the reference host', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      await expect(getPullAuthForReference({ getAuthPull }, image, 'ghcr.io/o/a:1')).resolves.toBe(
        credential,
      );
    });

    test('withholds the credential when the reference names another host', async () => {
      const getAuthPull = vi.fn().mockResolvedValue(credential);
      const onWithheld = vi.fn();
      await expect(
        getPullAuthForReference({ getAuthPull }, image, 'LOCALHOST/x:1', onWithheld),
      ).resolves.toBeUndefined();
      expect(getAuthPull).not.toHaveBeenCalled();
      expect(onWithheld).toHaveBeenCalledOnce();
    });

    test('returns undefined for a component without getAuthPull', async () => {
      await expect(getPullAuthForReference({}, image, 'ghcr.io/o/a:1')).resolves.toBeUndefined();
    });
  });

  describe('registryComponentServesImage', () => {
    const image = { registry: { name: 'x', url: 'ghcr.io' } } as never;

    test('is true when match accepts the image', () => {
      expect(registryComponentServesImage({ match: () => true }, image)).toBe(true);
    });

    test('is false when there is no component', () => {
      expect(registryComponentServesImage(undefined, image)).toBe(false);
      expect(registryComponentServesImage(undefined, image, { requireMatch: false })).toBe(false);
    });

    test('is false when match rejects or throws', () => {
      expect(registryComponentServesImage({ match: () => false }, image)).toBe(false);
      expect(
        registryComponentServesImage(
          {
            match: () => {
              throw new Error('boom');
            },
          },
          image,
        ),
      ).toBe(false);
    });

    test('requires match by default and tolerates its absence only on request', () => {
      expect(registryComponentServesImage({}, image)).toBe(false);
      expect(registryComponentServesImage({}, image, { requireMatch: false })).toBe(true);
      expect(
        registryComponentServesImage({ match: () => false }, image, { requireMatch: false }),
      ).toBe(false);
    });
  });
});
