import {
  getLocalImageId,
  isImmutableDigest,
  isScannedRefPinnedTo,
  runningImageReplaced,
} from './digest.js';

describe('isImmutableDigest', () => {
  test('accepts a lowercase sha256 content digest', () => {
    expect(isImmutableDigest(`sha256:${'a1'.repeat(32)}`)).toBe(true);
  });

  test.each([
    ['a tag the registry fell back to', '2.0.0'],
    ['a short digest', 'sha256:abc'],
    ['uppercase hex', `sha256:${'A'.repeat(64)}`],
    ['another algorithm', `sha512:${'a'.repeat(64)}`],
    ['trailing text', `sha256:${'a'.repeat(64)} `],
    ['a whole reference', `registry/app@sha256:${'a'.repeat(64)}`],
    ['undefined', undefined],
    ['a number', 5],
  ])('rejects %s', (_label, value) => {
    expect(isImmutableDigest(value)).toBe(false);
  });
});

describe('isScannedRefPinnedTo', () => {
  const digest = `sha256:${'a'.repeat(64)}`;

  test('accepts a digest reference with or without a tag', () => {
    expect(isScannedRefPinnedTo(`registry/app@${digest}`, digest)).toBe(true);
    expect(isScannedRefPinnedTo(`registry/app:1.0@${digest}`, digest)).toBe(true);
  });

  test.each([
    ['a tag reference', 'registry/app:1.0'],
    ['another digest', `registry/app@sha256:${'b'.repeat(64)}`],
    ['a missing reference', undefined],
  ])('rejects %s', (_label, ref) => {
    expect(isScannedRefPinnedTo(ref, digest)).toBe(false);
  });

  test('rejects a digest that is not immutable', () => {
    expect(isScannedRefPinnedTo('registry/app@latest', 'latest')).toBe(false);
  });
});

describe('runningImageReplaced', () => {
  const ref = (id: string | undefined, digest?: string) => ({
    image: { id, digest: { value: digest } },
  });

  test('treats a changed image id as a replacement even with the same digest', () => {
    expect(runningImageReplaced(ref('a', 'sha256:x'), ref('b', 'sha256:x'))).toBe(true);
  });

  test('ignores digest changes while the image id is unchanged', () => {
    expect(runningImageReplaced(ref('a', 'sha256:index'), ref('a', 'sha256:platform'))).toBe(false);
  });

  test('treats a digest that appears mid-scan as a replacement even with the same image id', () => {
    expect(runningImageReplaced(ref('a', undefined), ref('a', 'sha256:first'))).toBe(true);
    expect(runningImageReplaced(ref(undefined, undefined), ref(undefined, 'sha256:first'))).toBe(
      true,
    );
  });

  test('keeps a scan that started without a digest when none appeared', () => {
    expect(runningImageReplaced(ref('a', undefined), ref('a', undefined))).toBe(false);
  });

  test('falls back to the digest when an image id is missing', () => {
    expect(runningImageReplaced(ref(undefined, 'sha256:x'), ref('a', 'sha256:y'))).toBe(true);
    expect(runningImageReplaced(ref(undefined, 'sha256:x'), ref(undefined, 'sha256:x'))).toBe(
      false,
    );
    expect(runningImageReplaced(ref(undefined, 'sha256:x'), ref('a', 'sha256:x'))).toBe(false);
    expect(runningImageReplaced(undefined, undefined)).toBe(false);
  });

  test('compares containers that have no image record', () => {
    expect(runningImageReplaced({}, {})).toBe(false);
    expect(runningImageReplaced(ref('a'), {})).toBe(false);
    expect(runningImageReplaced({}, ref(undefined, 'sha256:x'))).toBe(true);
  });
});

describe('getLocalImageId', () => {
  const imageId = `sha256:${'d'.repeat(64)}`;

  test('returns the image id of a locally built image', () => {
    expect(getLocalImageId({ image: { isLocalImage: true, id: imageId } })).toBe(imageId);
  });

  test.each([
    ['a registry image', { isLocalImage: false, id: imageId }],
    ['an image with no origin flag', { id: imageId }],
    ['a local image with no id', { isLocalImage: true }],
    ['a local image with a malformed id', { isLocalImage: true, id: 'sha256:abc' }],
  ])('returns nothing for %s', (_label, image) => {
    expect(getLocalImageId({ image })).toBeUndefined();
  });

  test('returns nothing for a container with no image record', () => {
    expect(getLocalImageId({})).toBeUndefined();
    expect(getLocalImageId(undefined)).toBeUndefined();
  });
});
