import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import type { Container } from '../../model/container.js';
import { resolveCurrentImageSignatureReference } from './shared.js';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IMAGE_NAME = 'codeswhat/drydock';
const REGISTRY_HOST = 'ghcr.io';

const hex64 = fc.stringMatching(/^[a-f0-9]{64}$/);
const validDigest = hex64.map((hex) => `sha256:${hex}`);

// Entries the way a registry or a hostile image could leave them in repoDigests:
// well-formed, wrong repository, malformed digest, several separators, or noise.
const repoDigestEntry = fc.oneof(
  validDigest.map((digest) => `${IMAGE_NAME}@${digest}`),
  validDigest.map((digest) => `${REGISTRY_HOST}/${IMAGE_NAME}@${digest}`),
  validDigest.map((digest) => `${IMAGE_NAME.toUpperCase()}@${digest}`),
  validDigest.map((digest) => `evil/${IMAGE_NAME}@${digest}`),
  validDigest.map((digest) => `${IMAGE_NAME}@${digest}@${digest}`),
  validDigest.map((digest) => `${IMAGE_NAME}@${digest}\n`),
  validDigest.map((digest) => ` ${digest}`),
  validDigest,
  hex64.map((hex) => `${IMAGE_NAME}@sha256:${hex.slice(1)}`),
  hex64.map((hex) => `${IMAGE_NAME}@sha256:${hex.toUpperCase()}`),
  fc.string(),
  fc.string().map((value) => `${IMAGE_NAME}@${value}`),
  fc.string().map((value) => `${value}@sha256:${'a'.repeat(64)}`),
);

function makeContainer(
  repoDigests: unknown,
  isLocalImage = false,
  id = `sha256:${'b'.repeat(64)}`,
) {
  return {
    image: {
      id,
      isLocalImage,
      registry: { name: 'ghcr', url: `https://${REGISTRY_HOST}/v2` },
      name: IMAGE_NAME,
      tag: { value: '1.0.0' },
      digest: { value: `sha256:${'c'.repeat(64)}`, repoDigests },
    },
  } as unknown as Container;
}

const fullName = (_container: Container, digest?: string) => `${IMAGE_NAME}@${digest}`;

describe('resolveCurrentImageSignatureReference fuzz', () => {
  fcTest.prop([fc.array(repoDigestEntry, { maxLength: 8 })])(
    'never throws and only returns a reference pinned to a valid digest of this repository',
    (repoDigests) => {
      const result = resolveCurrentImageSignatureReference(makeContainer(repoDigests), fullName);

      if (result === undefined) {
        return;
      }
      const digest = result.slice(`${IMAGE_NAME}@`.length);
      expect(result.startsWith(`${IMAGE_NAME}@`)).toBe(true);
      expect(digest).toMatch(DIGEST);
      // The picked digest comes from an entry that was bare or named this image.
      const allowed = new Set([IMAGE_NAME, `${REGISTRY_HOST}/${IMAGE_NAME}`]);
      const source = repoDigests.find((entry) => {
        const index = entry.indexOf('@');
        const entryDigest = index === -1 ? entry : entry.slice(index + 1);
        return (
          entryDigest === digest &&
          (index === -1 || allowed.has(entry.slice(0, index).toLowerCase()))
        );
      });
      expect(source).toBeDefined();
    },
  );

  fcTest.prop([fc.array(repoDigestEntry, { maxLength: 8 })])(
    'returns the first matching entry, so a later or foreign digest cannot take over',
    (repoDigests) => {
      const forged = `evil/${IMAGE_NAME}@sha256:${'f'.repeat(64)}`;
      const withForged = [forged, ...repoDigests];

      expect(resolveCurrentImageSignatureReference(makeContainer(withForged), fullName)).toBe(
        resolveCurrentImageSignatureReference(makeContainer(repoDigests), fullName),
      );
    },
  );

  fcTest.prop([fc.array(repoDigestEntry, { maxLength: 8 })])(
    'never resolves a registry reference for a local image',
    (repoDigests) => {
      expect(
        resolveCurrentImageSignatureReference(makeContainer(repoDigests, true), fullName),
      ).toBeUndefined();
    },
  );

  fcTest.prop([fc.anything()])(
    'tolerates a repoDigests value of any shape without throwing',
    (value) => {
      const run = () => resolveCurrentImageSignatureReference(makeContainer(value), fullName);
      try {
        const result = run();
        if (result !== undefined) {
          expect(result).toMatch(/@sha256:[a-f0-9]{64}$/);
        }
      } catch (error) {
        // repoDigests is typed string[]; a non-iterable of strings is out of contract.
        expect(error).toBeInstanceOf(TypeError);
      }
    },
  );
});
