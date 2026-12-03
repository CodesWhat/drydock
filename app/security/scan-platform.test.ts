import {
  platformFromImageInspect,
  platformsMatch,
  readGrypePlatform,
  readTrivyPlatform,
  ScanPlatformMismatchError,
} from './scan-platform.js';

describe('platformFromImageInspect', () => {
  test.each([
    [{ Os: 'linux', Architecture: 'amd64' }, 'linux/amd64'],
    [{ Os: 'linux', Architecture: 'arm64' }, 'linux/arm64'],
    [{ Os: 'linux', Architecture: 'arm64', Variant: 'v8' }, 'linux/arm64'],
    [{ Os: 'linux', Architecture: 'arm', Variant: 'v7' }, 'linux/arm/v7'],
    [{ Os: 'linux', Architecture: 'aarch64' }, 'linux/arm64'],
    [{ Os: 'Linux', Architecture: 'x86_64' }, 'linux/amd64'],
  ])('%j -> %s', (inspected, expected) => {
    expect(platformFromImageInspect(inspected)).toBe(expected);
  });

  test.each([
    [{ Architecture: 'amd64' }],
    [{ Os: 'linux' }],
    [{}],
    [{ Os: '', Architecture: ' ' }],
  ])('returns undefined when Os or Architecture is missing: %j', (inspected) => {
    expect(platformFromImageInspect(inspected)).toBeUndefined();
  });

  test('returns undefined for a missing inspect', () => {
    expect(platformFromImageInspect(undefined)).toBeUndefined();
  });
});

describe('platform readers', () => {
  test('readTrivyPlatform reads Metadata.ImageConfig', () => {
    expect(
      readTrivyPlatform({
        Metadata: { ImageConfig: { os: 'linux', architecture: 'arm', variant: 'v7' } },
      }),
    ).toBe('linux/arm/v7');
    expect(
      readTrivyPlatform({ Metadata: { ImageConfig: { os: 'linux', architecture: 'arm64' } } }),
    ).toBe('linux/arm64');
  });

  test.each([[null], [{}], [{ Metadata: {} }], [{ Metadata: { ImageConfig: { os: 'linux' } } }]])(
    'readTrivyPlatform returns undefined for %j',
    (raw) => {
      expect(readTrivyPlatform(raw)).toBeUndefined();
    },
  );

  test('readGrypePlatform reads source.target', () => {
    expect(readGrypePlatform({ source: { target: { os: 'linux', architecture: 'amd64' } } })).toBe(
      'linux/amd64',
    );
  });

  test.each([[undefined], [[]], [{ source: {} }], [{ source: { target: { os: 'linux' } } }]])(
    'readGrypePlatform returns undefined for %j',
    (raw) => {
      expect(readGrypePlatform(raw)).toBeUndefined();
    },
  );
});

describe('readGrypePlatform variant', () => {
  test('reads architectureVariant, and falls back to variant', () => {
    expect(
      readGrypePlatform({
        source: { target: { os: 'linux', architecture: 'arm', architectureVariant: 'v6' } },
      }),
    ).toBe('linux/arm/v6');
    expect(
      readGrypePlatform({
        source: { target: { os: 'linux', architecture: 'arm', variant: 'v7' } },
      }),
    ).toBe('linux/arm/v7');
  });
});

describe('platformsMatch', () => {
  test('matches the same platform and normalizes arm64 v8', () => {
    expect(platformsMatch('linux/arm64', 'linux/arm64')).toBe(true);
    expect(platformsMatch('linux/arm64/v8', 'linux/arm64')).toBe(true);
    expect(platformsMatch('linux/amd64', 'Linux/x86_64')).toBe(true);
  });

  test('a different architecture or os does not match', () => {
    expect(platformsMatch('linux/arm64', 'linux/amd64')).toBe(false);
    expect(platformsMatch('linux/amd64', 'windows/amd64')).toBe(false);
  });

  test('arm variants must agree when both are reported', () => {
    expect(platformsMatch('linux/arm/v7', 'linux/arm/v6')).toBe(false);
    expect(platformsMatch('linux/arm/v7', 'linux/arm/v7')).toBe(true);
    expect(platformsMatch('linux/arm/v7', 'linux/arm')).toBe(true);
  });

  test('a platform without an architecture cannot be compared and passes', () => {
    expect(platformsMatch('linux', 'linux/amd64')).toBe(true);
    expect(platformsMatch('linux/amd64', 'linux')).toBe(true);
  });

  test('an unreported platform cannot be verified and passes', () => {
    expect(platformsMatch('linux/arm64', undefined)).toBe(true);
  });
});

test('ScanPlatformMismatchError carries both platforms', () => {
  const error = new ScanPlatformMismatchError('linux/arm64', 'linux/amd64');
  expect(error).toBeInstanceOf(Error);
  expect(error.expected).toBe('linux/arm64');
  expect(error.scanned).toBe('linux/amd64');
  expect(error.message).toBe('Security scanner scanned linux/amd64, expected linux/arm64');
});
