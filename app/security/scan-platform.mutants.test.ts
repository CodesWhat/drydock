import {
  platformFromImageInspect,
  platformsMatch,
  readGrypePlatform,
  readTrivyPlatform,
  ScanPlatformMismatchError,
} from './scan-platform.js';

describe('platformFromImageInspect', () => {
  test('is undefined for missing or incomplete inspect data', () => {
    expect(platformFromImageInspect(undefined)).toBeUndefined();
    expect(platformFromImageInspect(null)).toBeUndefined();
    expect(platformFromImageInspect({ Os: 'linux' })).toBeUndefined();
    expect(platformFromImageInspect({ Architecture: 'amd64' })).toBeUndefined();
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 5 })).toBeUndefined();
  });

  test('trims, lower-cases and treats blank parts as missing', () => {
    expect(platformFromImageInspect({ Os: ' Linux ', Architecture: ' AMD64 ' })).toBe(
      'linux/amd64',
    );
    expect(platformFromImageInspect({ Os: '  ', Architecture: 'amd64' })).toBeUndefined();
    expect(platformFromImageInspect({ Os: 'linux', Architecture: '' })).toBeUndefined();
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'arm', Variant: '   ' })).toBe(
      'linux/arm',
    );
  });

  test('normalises architecture aliases', () => {
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'x86_64' })).toBe('linux/amd64');
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'X86-64' })).toBe('linux/amd64');
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'aarch64' })).toBe('linux/arm64');
  });

  test('drops the v8 variant only for arm64', () => {
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'arm64', Variant: 'v8' })).toBe(
      'linux/arm64',
    );
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'aarch64', Variant: 'V8' })).toBe(
      'linux/arm64',
    );
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'arm', Variant: 'v8' })).toBe(
      'linux/arm/v8',
    );
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'arm64', Variant: 'v9' })).toBe(
      'linux/arm64/v9',
    );
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'arm', Variant: 'v7' })).toBe(
      'linux/arm/v7',
    );
    expect(platformFromImageInspect({ Os: 'linux', Architecture: 'amd64', Variant: 'v8' })).toBe(
      'linux/amd64/v8',
    );
  });
});

describe('readTrivyPlatform', () => {
  test('rejects anything that is not Metadata.ImageConfig records', () => {
    for (const raw of [
      undefined,
      null,
      'x',
      [],
      {},
      { Metadata: null },
      { Metadata: [] },
      { Metadata: {} },
      { Metadata: { ImageConfig: [] } },
      { Metadata: { ImageConfig: 'linux' } },
    ]) {
      expect(readTrivyPlatform(raw)).toBeUndefined();
    }
  });

  test('reads os, architecture and variant', () => {
    expect(
      readTrivyPlatform({
        Metadata: { ImageConfig: { os: 'linux', architecture: 'arm', variant: 'v7' } },
      }),
    ).toBe('linux/arm/v7');
  });
});

describe('readGrypePlatform', () => {
  test('rejects anything that is not source.target records', () => {
    for (const raw of [
      undefined,
      null,
      'x',
      [],
      {},
      { source: null },
      { source: [] },
      { source: {} },
      { source: { target: [] } },
      { source: { target: 'linux' } },
    ]) {
      expect(readGrypePlatform(raw)).toBeUndefined();
    }
  });

  test('prefers architectureVariant and falls back to variant', () => {
    expect(
      readGrypePlatform({
        source: {
          target: { os: 'linux', architecture: 'arm', architectureVariant: 'v6', variant: 'v7' },
        },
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
  test('an unreported platform passes', () => {
    expect(platformsMatch('linux/amd64', undefined)).toBe(true);
  });

  test('unparseable sides pass', () => {
    expect(platformsMatch('linux', 'linux/amd64')).toBe(true);
    expect(platformsMatch('linux/amd64', 'linux')).toBe(true);
    expect(platformsMatch('', 'linux/amd64')).toBe(true);
    expect(platformsMatch('linux/amd64', '/amd64')).toBe(true);
  });

  test('os and architecture must both match', () => {
    expect(platformsMatch('linux/amd64', 'linux/amd64')).toBe(true);
    expect(platformsMatch('linux/amd64', 'linux/arm64')).toBe(false);
    expect(platformsMatch('linux/amd64', 'windows/amd64')).toBe(false);
  });

  test('compares normalised forms', () => {
    expect(platformsMatch('linux/x86_64', 'linux/amd64')).toBe(true);
    expect(platformsMatch('Linux/AARCH64', 'linux/arm64/v8')).toBe(true);
  });

  test('a variant only counts when both sides report one', () => {
    expect(platformsMatch('linux/arm/v7', 'linux/arm')).toBe(true);
    expect(platformsMatch('linux/arm', 'linux/arm/v7')).toBe(true);
    expect(platformsMatch('linux/arm/v7', 'linux/arm/v7')).toBe(true);
    expect(platformsMatch('linux/arm/v7', 'linux/arm/v6')).toBe(false);
    expect(platformsMatch('linux/arm64/v8', 'linux/arm64/v9')).toBe(true);
  });
});

describe('ScanPlatformMismatchError', () => {
  test('carries both platforms and a readable message', () => {
    const error = new ScanPlatformMismatchError('linux/amd64', 'linux/arm64');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ScanPlatformMismatchError');
    expect(error.expected).toBe('linux/amd64');
    expect(error.scanned).toBe('linux/arm64');
    expect(error.message).toBe('Security scanner scanned linux/arm64, expected linux/amd64');
  });
});
