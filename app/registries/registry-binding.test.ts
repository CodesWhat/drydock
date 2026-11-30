import {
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
