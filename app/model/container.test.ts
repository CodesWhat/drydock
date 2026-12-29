import fs from 'node:fs/promises';
import * as container from './container.js';
import { daysToMs } from './maturity-policy.js';

function createContainerWithError(errorMessage) {
  return {
    id: 'container-error-123456789',
    name: 'test-error',
    watcher: 'test',
    image: {
      id: 'image-error-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
    error: {
      message: errorMessage,
    },
  };
}

function createContainerWithSecurity(security: Record<string, unknown>) {
  return {
    id: 'container-security-123456789',
    name: 'security-test',
    watcher: 'test',
    image: {
      id: 'image-security-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
    security,
  };
}

function createValidContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
    ...overrides,
  };
}

test.each(['starting', 'healthy', 'unhealthy'])('validate round-trips health=%s', (health) => {
  expect(container.validate(createValidContainer({ health })).health).toBe(health);
});

test('validate retains the candidate software version independently of the installed version', () => {
  const input = createValidContainer({ result: { tag: 'latest', softwareVersion: '2026.8.2' } });
  Object.assign(input.image, { softwareVersion: '2026.7.5' });
  const result = container.validate(input);
  expect(result.result).toHaveProperty('softwareVersion', '2026.8.2');
  expect(result.image.softwareVersion).toBe('2026.7.5');
});

test.each(['updatePolicy', 'updatePolicyOverrides'])(
  'validate bounds release maturity in %s',
  (field) => {
    for (const policy of [
      { maturitySkipReleases: -1 },
      { maturitySkipReleases: 101 },
      { maturitySkipReleases: 1.5 },
      { maturityReleaseFallbackDays: -1 },
      { maturityReleaseFallbackDays: 366 },
    ]) {
      expect(() => container.validate(createValidContainer({ [field]: policy }))).toThrow();
    }
  },
);

test('validate rejects malformed candidate release evidence', () => {
  for (const releaseMaturity of [
    { version: '2.0.2', family: '2', earlierReleases: -1 },
    { version: '2.0.2', family: '2', earlierReleases: 1.5 },
    { earlierReleases: 2 },
  ]) {
    expect(() =>
      container.validate(createValidContainer({ result: { releaseMaturity } })),
    ).toThrow();
  }
});

test('validate accepts channel maturity evidence and rejects malformed evidence', () => {
  const channelMaturity = {
    source: 'channel',
    channel: 'registry-1.docker.io/tautulli/tautulli:beta|linux/amd64',
    anchorDigest: 'sha256:aaa',
    successors: 2,
    coldStart: false,
    targetDigest: 'sha256:bbb',
    targetFirstSeenAt: '2026-11-01T00:00:00.000Z',
  };

  expect(
    container.validate(createValidContainer({ result: { channelMaturity } })).result
      ?.channelMaturity,
  ).toEqual(channelMaturity);
  for (const broken of [
    { ...channelMaturity, successors: -1 },
    { ...channelMaturity, successors: 1.5 },
    { ...channelMaturity, source: 'family' },
    { ...channelMaturity, coldStart: undefined },
    { ...channelMaturity, targetFirstSeenAt: 'yesterday' },
  ]) {
    expect(() =>
      container.validate(createValidContainer({ result: { channelMaturity: broken } })),
    ).toThrow();
  }
});

test.each([{}, [], true, 'v'.repeat(257)])(
  'validate rejects unusable candidate software version %j',
  (softwareVersion) => {
    expect(() =>
      container.validate(createValidContainer({ result: { softwareVersion } })),
    ).toThrow();
  },
);

test('validate round-trips effective tagCeiling', () => {
  expect(container.validate(createValidContainer({ tagCeiling: 'minor' })).tagCeiling).toBe(
    'minor',
  );
});

test.each([true, false])('validate round-trips effective tagPinInfo=%s (#498)', (tagPinInfo) => {
  expect(container.validate(createValidContainer({ tagPinInfo })).tagPinInfo).toBe(tagPinInfo);
});

test('validate accepts absent health and degrades an unknown health without mutating its input', () => {
  expect(container.validate(createValidContainer())).not.toHaveProperty('health');
  const input = createValidContainer({ health: 'bogus' });
  expect(container.validate(input).health).toBeUndefined();
  expect(input.health).toBe('bogus');
});

test.each([
  ['starting', 'starting'],
  ['healthy', 'healthy'],
  ['unhealthy', 'unhealthy'],
  [undefined, undefined],
  [null, undefined],
  ['none', undefined],
  [42, undefined],
])('normalizeContainerHealth(%s) returns %s', (value, expected) => {
  expect(container.normalizeContainerHealth(value)).toBe(expected);
});

test.each([
  [0, 0],
  [3, 3],
  [-1, undefined],
  [1.5, undefined],
  [Number.NaN, undefined],
  ['3', undefined],
  [undefined, undefined],
])('normalizeHealthFailingStreak(%s) returns %s', (value, expected) => {
  expect(container.normalizeHealthFailingStreak(value)).toBe(expected);
});

test('validate keeps a failing streak and rejects a negative one', () => {
  expect(
    container.validate(createValidContainer({ healthFailingStreak: 2 })).healthFailingStreak,
  ).toBe(2);
  expect(() => container.validate(createValidContainer({ healthFailingStreak: -1 }))).toThrow();
});

const UNKNOWN_UPDATE_KIND = {
  kind: 'unknown',
  localValue: undefined,
  remoteValue: undefined,
  semverDiff: 'unknown',
};

test('testable_getRawTagUpdate should return unknown for missing tags and created-only differences', () => {
  expect(
    container.testable_getRawTagUpdate({
      image: {
        tag: { semver: true },
      },
      result: {
        tag: '1.0.1',
      },
    }),
  ).toEqual(UNKNOWN_UPDATE_KIND);

  expect(
    container.testable_getRawTagUpdate({
      image: {
        tag: { value: '1.0.0', semver: true },
        created: '2024-01-01T00:00:00.000Z',
      },
      result: {
        created: '2024-02-01T00:00:00.000Z',
      },
    }),
  ).toEqual(UNKNOWN_UPDATE_KIND);
});

test('testable_getRawDigestUpdate should require watch mode, both digests, and a changed digest', () => {
  expect(
    container.testable_getRawDigestUpdate({
      image: {
        digest: {
          watch: false,
          value: 'sha256:current',
        },
      },
      result: {
        digest: 'sha256:next',
      },
    }),
  ).toEqual(UNKNOWN_UPDATE_KIND);

  expect(
    container.testable_getRawDigestUpdate({
      image: {
        digest: {
          watch: true,
          value: 'sha256:current',
        },
      },
      result: {
        digest: 'sha256:next',
      },
    }),
  ).toEqual({
    kind: 'digest',
    localValue: 'sha256:current',
    remoteValue: 'sha256:next',
    semverDiff: 'unknown',
  });
});

describe('digest update semver diff from the image version label', () => {
  function digestUpdate(
    localVersion: string | undefined,
    remoteVersion: string | undefined,
    extra: Record<string, unknown> = {},
  ) {
    return container.testable_getRawDigestUpdate({
      image: {
        digest: { watch: true, value: 'sha256:current' },
        softwareVersion: localVersion,
      },
      result: { digest: 'sha256:next', softwareVersion: remoteVersion },
      ...extra,
    } as never);
  }

  test.each([
    ['1.2.3', '1.2.4', 'patch'],
    ['1.2.3', '1.3.0', 'minor'],
    ['1.2.3', '2.0.0', 'major'],
    ['v1.2.3', 'v1.2.4', 'patch'],
    ['1.2.3', '1.2.4-rc.1', 'patch'],
    ['1.2.3-rc.1', '1.2.3-rc.2', 'prerelease'],
    ['16.1', '16.2', 'minor'],
  ])('reports %s -> %s as %s while keeping the digests as values', (local, remote, expected) => {
    expect(digestUpdate(local, remote)).toEqual({
      kind: 'digest',
      localValue: 'sha256:current',
      remoteValue: 'sha256:next',
      semverDiff: expected,
    });
  });

  test('applies the container tag transform to both versions', () => {
    expect(
      digestUpdate('2.1.0-ls10', '2.2.0-ls11', {
        transformTags: '^(\\d+\\.\\d+\\.\\d+)-ls\\d+$ => $1',
      }).semverDiff,
    ).toBe('minor');
  });

  test.each([
    ['local version missing', undefined, '1.2.4'],
    ['remote version missing (label absent or config fetch failed)', '1.2.3', undefined],
    ['both versions missing', undefined, undefined],
    ['local version not numeric', 'nightly', '1.2.4'],
    ['remote version not numeric', '1.2.3', 'build-124'],
    ['remote version has a v prefix but no digits', '1.2.3', 'vNext'],
    ['versions equal (rebuild of the same release)', '1.2.3', '1.2.3'],
    ['remote version older (tag moved backwards)', '1.3.0', '1.2.0'],
  ])('stays unknown when %s', (_name, local, remote) => {
    expect(digestUpdate(local, remote).semverDiff).toBe('unknown');
    expect(digestUpdate(local, remote).kind).toBe('digest');
  });

  test('stays unknown when the tag transform leaves a version that is not semver', () => {
    expect(digestUpdate('1.2.3', '1.2.4', { transformTags: '^.*$ => nope' }).semverDiff).toBe(
      'unknown',
    );
  });

  test('getRawUpdateKind carries the diff for a digest-only update and leaves tag updates alone', () => {
    expect(
      container.testable_getRawUpdateKind({
        image: {
          tag: { value: 'latest', semver: false },
          digest: { watch: true, value: 'sha256:current' },
          softwareVersion: '1.2.3',
        },
        result: { tag: 'latest', digest: 'sha256:next', softwareVersion: '1.3.0' },
      } as never),
    ).toEqual({
      kind: 'digest',
      localValue: 'sha256:current',
      remoteValue: 'sha256:next',
      semverDiff: 'minor',
    });

    expect(
      container.testable_getRawUpdateKind({
        image: {
          tag: { value: '1.2.3', semver: true },
          digest: { watch: true, value: 'sha256:current' },
          softwareVersion: '1.2.3',
        },
        result: { tag: '2.0.0', digest: 'sha256:next', softwareVersion: '1.2.4' },
      } as never),
    ).toEqual({
      kind: 'tag',
      localValue: '1.2.3',
      remoteValue: '2.0.0',
      semverDiff: 'major',
    });
  });

  test('tag updates still map pre* diffs and non-semver tags as before', () => {
    const tagUpdate = (local: string, remote: string, semver: boolean) =>
      container.testable_getRawTagUpdate({
        image: { tag: { value: local, semver } },
        result: { tag: remote },
      } as never).semverDiff;

    expect(tagUpdate('1.0.0', '2.0.0-rc.1', true)).toBe('major');
    expect(tagUpdate('1.0.0', '1.1.0-rc.1', true)).toBe('minor');
    expect(tagUpdate('1.0.0', '1.0.1-rc.1', true)).toBe('patch');
    expect(tagUpdate('1.0.0-rc.1', '1.0.0-rc.2', true)).toBe('prerelease');
    expect(tagUpdate('1.0.0', '1.0.1', false)).toBe('unknown');
  });
});

test('testable_getRawUpdateKind should prefer tag updates and otherwise fall back to digest updates', () => {
  expect(
    container.testable_getRawUpdateKind({
      image: {
        tag: { value: '1.0.0', semver: true },
        digest: { watch: true, value: 'sha256:current' },
      },
      result: {
        tag: '1.0.1',
        digest: 'sha256:next',
      },
    }),
  ).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.0.1',
    semverDiff: 'patch',
  });

  expect(
    container.testable_getRawUpdateKind({
      image: {
        tag: { value: 'latest', semver: false },
        digest: { watch: true, value: 'sha256:current' },
      },
      result: {
        tag: 'latest',
        digest: 'sha256:next',
      },
    }),
  ).toEqual({
    kind: 'digest',
    localValue: 'sha256:current',
    remoteValue: 'sha256:next',
    semverDiff: 'unknown',
  });
});

test('testable_hasRawUpdate should account for created-date and digest branches', () => {
  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        created: '2024-01-01T00:00:00.000Z',
      },
      result: {
        tag: '1.0.0',
        created: '2024-02-01T00:00:00.000Z',
      },
    }),
  ).toBe(true);

  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: 'latest', semver: false },
        digest: { watch: true, value: 'sha256:current' },
      },
      result: {
        tag: 'latest',
        digest: 'sha256:current',
      },
    }),
  ).toBe(false);

  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: 'latest', semver: false },
        digest: { watch: true, value: 'sha256:current' },
      },
      result: {
        tag: 'latest',
        digest: 'sha256:next',
      },
    }),
  ).toBe(true);
});

test('testable_hasRawUpdate should not report a tag update when result.tag is undefined', () => {
  // Bug: when a 429/error leaves result.tag undefined, transformTag(undefined)
  // produced undefined and localTag !== remoteTag was true → spurious update.
  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
      },
      result: {
        // tag intentionally absent — simulates partial result after registry error
      },
    }),
  ).toBe(false);
});

test('testable_hasRawUpdate should still report a tag update when result.tag is defined and different', () => {
  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
      },
      result: {
        tag: '1.0.1',
      },
    }),
  ).toBe(true);
});

test('testable_hasRawUpdate should report a digest update even when result.tag is undefined', () => {
  // A container whose registry scan returned a digest but no tag should still
  // trigger an update for the digest change; the tag guard must not suppress it.
  expect(
    container.testable_hasRawUpdate({
      image: {
        tag: { value: 'latest', semver: false },
        digest: { watch: true, value: 'sha256:old' },
      },
      result: {
        // tag absent — simulates partial registry result
        digest: 'sha256:new',
      },
    }),
  ).toBe(true);
});

test('testable_isUpdateSuppressed should handle snooze, skip-tags, and skip-digests directly', () => {
  const futureSnooze = new Date(Date.now() + daysToMs(1)).toISOString();

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          snoozeUntil: futureSnooze,
        },
      },
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(true);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          skipTags: ['1.0.1'],
        },
      },
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(true);

  expect(
    container.testable_isUpdateSuppressed(
      { updatePolicy: { skipTags: ['major:1'] } },
      { kind: 'tag', remoteValue: '1.0.1', semverDiff: 'patch' },
    ),
  ).toBe(true);

  expect(
    container.testable_isUpdateSuppressed(
      { updatePolicy: { skipTags: ['minor:1.1'] } },
      { kind: 'tag', remoteValue: '1.0.1', semverDiff: 'patch' },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        transformTags: '^rel-(.*)$ => $1',
        updatePolicy: { skipTags: ['major:3'] },
      },
      { kind: 'tag', remoteValue: 'rel-3.0.1', semverDiff: 'patch' },
    ),
  ).toBe(true);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          skipDigests: ['sha256:next'],
        },
      },
      {
        kind: 'digest',
        remoteValue: 'sha256:next',
        semverDiff: 'unknown',
      },
    ),
  ).toBe(true);
});

test('testable_isUpdateSuppressed ignores skipTags for a same-tag digest update', () => {
  for (const entry of ['1.0.0', 'minor:1.0', 'major:1']) {
    expect(
      container.testable_isUpdateSuppressed(
        { updatePolicy: { skipTags: [entry] }, result: { tag: '1.0.0', digest: 'sha256:next' } },
        { kind: 'digest', remoteValue: 'sha256:next', semverDiff: 'unknown' },
      ),
    ).toBe(false);
  }
});

test('testable_isUpdateSuppressed should return false when no suppression rule applies', () => {
  const pastSnooze = new Date(Date.now() - daysToMs(1)).toISOString();
  const matureEnough = new Date(Date.now() - daysToMs(10)).toISOString();

  expect(
    container.testable_isUpdateSuppressed(
      {},
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          snoozeUntil: pastSnooze,
        },
      },
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          snoozeUntil: 'not-a-date',
        },
      },
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updateDetectedAt: matureEnough,
        updatePolicy: {
          maturityMode: 'mature',
          maturityMinAgeDays: 7,
        },
      },
      {
        kind: 'tag',
        remoteValue: '1.0.1',
        semverDiff: 'patch',
      },
    ),
  ).toBe(false);
});

test('release maturity suppresses automatic updates even after the day gate passes', () => {
  const current = createValidContainer({
    updateDetectedAt: new Date(Date.now() - daysToMs(20)).toISOString(),
    updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 5, maturitySkipReleases: 2 },
    result: {
      tag: '2.0.2',
      releaseMaturity: { version: '2.0.2', family: '2', earlierReleases: 1 },
    },
  });
  const updateKind = { kind: 'tag', remoteValue: '2.0.2', semverDiff: 'patch' };
  expect(container.testable_isUpdateSuppressed(current, updateKind)).toBe(true);
  current.result.releaseMaturity.earlierReleases = 2;
  expect(container.testable_isUpdateSuppressed(current, updateKind)).toBe(false);
});

test('testable_isUpdateSuppressed should ignore skip lists without matching kinds and remote values', () => {
  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          skipTags: ['1.0.1'],
        },
      },
      {
        kind: 'tag',
        semverDiff: 'patch',
      },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          skipDigests: ['sha256:next'],
        },
      },
      {
        kind: 'digest',
        semverDiff: 'unknown',
      },
    ),
  ).toBe(false);

  expect(
    container.testable_isUpdateSuppressed(
      {
        updatePolicy: {
          skipTags: ['1.0.1'],
          skipDigests: ['sha256:next'],
        },
      },
      {
        kind: 'unknown',
        remoteValue: '1.0.1',
        semverDiff: 'unknown',
      },
    ),
  ).toBe(false);
});

test('testable_getRawUpdateAge should resolve the trust-aware clock and ignore missing update state', () => {
  const now = Date.now();
  const firstSeenAt = new Date(now - daysToMs(3)).toISOString();
  const publishedAt = new Date(now - daysToMs(1)).toISOString();

  // publishedAt has no publishedAtTrusted flag — ignored, falls back to firstSeenAt.
  expect(
    container.testable_getRawUpdateAge({
      updateAvailable: true,
      firstSeenAt,
      result: {
        publishedAt,
      },
    }),
  ).toBeGreaterThanOrEqual(daysToMs(3) - 5_000);

  expect(
    container.testable_getRawUpdateAge({
      updateAvailable: false,
      firstSeenAt,
      result: {
        publishedAt,
      },
    }),
  ).toBeUndefined();
});

test('testable_getRawUpdateAge uses a trusted publishedAt earlier than firstSeenAt', () => {
  const now = Date.now();
  const firstSeenAt = new Date(now - daysToMs(1)).toISOString();
  const publishedAt = new Date(now - daysToMs(6)).toISOString();

  expect(
    container.testable_getRawUpdateAge({
      updateAvailable: true,
      firstSeenAt,
      result: {
        publishedAt,
        publishedAtTrusted: true,
      },
    }),
  ).toBeGreaterThanOrEqual(daysToMs(6) - 5_000);
});

test('testable_resultChangedFunction should compare created timestamps and handle missing comparators', () => {
  const self = {
    result: {
      tag: '1.0.0',
      suggestedTag: '1.0.1',
      digest: 'sha256:current',
      created: '2024-01-01T00:00:00.000Z',
    },
  };

  expect(container.testable_resultChangedFunction.call(self, undefined)).toBe(true);
  expect(
    container.testable_resultChangedFunction.call(self, {
      result: {
        tag: '1.0.0',
        suggestedTag: '1.0.1',
        digest: 'sha256:current',
        created: '2024-01-01T00:00:00.000Z',
      },
    }),
  ).toBe(false);
  expect(
    container.testable_resultChangedFunction.call(self, {
      result: {
        tag: '1.0.0',
        suggestedTag: '1.0.1',
        digest: 'sha256:current',
        created: '2024-02-01T00:00:00.000Z',
      },
    }),
  ).toBe(true);
});

test('hasCandidateIdentityChanged should compare only tag and digest, ignoring display metadata', () => {
  expect(container.hasCandidateIdentityChanged(undefined, undefined)).toBe(false);
  expect(
    container.hasCandidateIdentityChanged(undefined, {
      tag: '1.0.0',
      digest: 'sha256:current',
    }),
  ).toBe(true);
  expect(
    container.hasCandidateIdentityChanged(
      {
        tag: '1.0.0',
        digest: 'sha256:current',
      },
      undefined,
    ),
  ).toBe(true);

  const currentResult = {
    tag: '1.0.0',
    suggestedTag: '1.0.1',
    digest: 'sha256:current',
    created: '2024-01-01T00:00:00.000Z',
  };

  expect(container.hasCandidateIdentityChanged(currentResult, { ...currentResult })).toBe(false);
  expect(
    container.hasCandidateIdentityChanged(currentResult, {
      ...currentResult,
      tag: '2.0.0',
    }),
  ).toBe(true);
  expect(
    container.hasCandidateIdentityChanged(currentResult, {
      ...currentResult,
      digest: 'sha256:other',
    }),
  ).toBe(true);
  // suggestedTag and created are display-only metadata and must not count as
  // a candidate identity change.
  expect(
    container.hasCandidateIdentityChanged(currentResult, {
      ...currentResult,
      suggestedTag: '1.0.2',
      created: '2024-02-01T00:00:00.000Z',
    }),
  ).toBe(false);
});

test('model should be validated when compliant', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',

    linkTemplate: 'https://release-${major}.${minor}.${patch}.acme.com',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '2.0.0',
    },
  });

  expect(containerValidated.resultChanged.name).toEqual('resultChangedFunction');
  delete containerValidated.resultChanged;

  expect(containerValidated).toStrictEqual({
    id: 'container-123456789',
    status: 'unknown',
    image: {
      architecture: 'arch',
      created: '2021-06-12T05:33:38.440Z',
      digest: {
        watch: false,
        repo: undefined,
      },
      id: 'image-123456789',
      name: 'organization/image',
      os: 'os',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      tag: {
        semver: true,
        value: '1.0.0',
      },
    },
    name: 'test',
    displayName: 'test',
    displayIcon: 'mdi:docker',

    linkTemplate: 'https://release-${major}.${minor}.${patch}.acme.com',
    link: 'https://release-1.0.0.acme.com',
    tagPinGated: false,
    tagPinned: true,
    updateAvailable: true,
    updateKind: {
      kind: 'tag',
      localValue: '1.0.0',
      remoteValue: '2.0.0',
      semverDiff: 'major',
    },
    result: {
      link: 'https://release-2.0.0.acme.com',
      tag: '2.0.0',
    },
    watcher: 'test',
    identityKey: '::test::test',
  });
});

test('model should accept sourceRepo and releaseNotes metadata', async () => {
  const containerValidated = container.validate({
    ...createValidContainer(),
    id: 'container-release-notes-123',
    sourceRepo: 'github.com/acme/service',
    image: {
      ...createValidContainer().image,
      id: 'image-release-notes-123',
    },
    result: {
      tag: '1.1.0',
      releaseNotes: {
        title: 'v1.1.0',
        body: 'Release body',
        url: 'https://github.com/acme/service/releases/tag/v1.1.0',
        publishedAt: '2026-03-01T00:00:00.000Z',
        provider: 'github',
      },
    },
  });

  expect(containerValidated.sourceRepo).toBe('github.com/acme/service');
  expect(containerValidated.result?.releaseNotes).toEqual({
    title: 'v1.1.0',
    body: 'Release body',
    url: 'https://github.com/acme/service/releases/tag/v1.1.0',
    publishedAt: '2026-03-01T00:00:00.000Z',
    provider: 'github',
  });
});

const releaseNotesWithUrl = (url: string) => ({
  title: 'v1.1.0',
  body: 'Release body',
  url,
  publishedAt: '2026-03-01T00:00:00.000Z',
  provider: 'github',
});

test.each(['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/notes', 'not a url'])(
  'release notes schema should reject url %s',
  (url) => {
    expect(
      container.containerReleaseNotesSchema.validate(releaseNotesWithUrl(url)).error,
    ).toBeDefined();
  },
);

test('release notes schema should accept http and https urls', () => {
  for (const url of [
    'http://example.com/notes',
    'https://github.com/acme/service/releases/tag/v1',
  ]) {
    expect(
      container.containerReleaseNotesSchema.validate(releaseNotesWithUrl(url)).error,
    ).toBeUndefined();
  }
});

test('validate should strip stored release notes with a mixed-case scheme the schema would reject', () => {
  const url = 'HTTPS://github.com/acme/service/releases/tag/v1.0';
  const containerValidated = container.validate({
    ...createValidContainer(),
    currentReleaseNotes: releaseNotesWithUrl(url),
    result: { tag: '1.1.0', releaseNotes: releaseNotesWithUrl(url) },
  });

  expect(containerValidated.currentReleaseNotes).toBeUndefined();
  expect(containerValidated.result?.releaseNotes).toBeUndefined();
});

test.each([
  'https://github.com/acme/service/releases/tag/v1.0-β',
  'https://github.com/acme/service/releases/tag/v1 0',
])(
  'validate should keep stored release notes whose url only needs percent-encoding (%s)',
  (url) => {
    const containerValidated = container.validate({
      ...createValidContainer(),
      currentReleaseNotes: releaseNotesWithUrl(url),
      result: { tag: '1.1.0', releaseNotes: releaseNotesWithUrl(url) },
    });

    expect(containerValidated.currentReleaseNotes?.url).toBe(encodeURI(url));
    expect(containerValidated.result?.releaseNotes?.url).toBe(encodeURI(url));
  },
);

test('validate should reject a non-object container', () => {
  expect(() => container.validate(undefined)).toThrow();
  expect(() => container.validate(null)).toThrow();
});

test('validate should still reject release notes that carry no url', () => {
  expect(() =>
    container.validate({
      ...createValidContainer(),
      currentReleaseNotes: { ...releaseNotesWithUrl('https://example.com'), url: undefined },
    }),
  ).toThrow();
});

test('validate should strip release notes with a non-http url instead of failing to load', () => {
  const base = createValidContainer();
  const containerValidated = container.validate({
    ...base,
    currentReleaseNotes: releaseNotesWithUrl('data:text/html,hi'),
    result: { tag: '1.1.0', releaseNotes: releaseNotesWithUrl('javascript:alert(1)') },
  });

  expect(containerValidated.currentReleaseNotes).toBeUndefined();
  expect(containerValidated.result?.releaseNotes).toBeUndefined();
  expect(containerValidated.result?.tag).toBe('1.1.0');
});

test('validate should strip only the current release notes when the update notes are safe', () => {
  const containerValidated = container.validate({
    ...createValidContainer(),
    currentReleaseNotes: releaseNotesWithUrl('data:text/html,hi'),
    result: { tag: '1.1.0', releaseNotes: releaseNotesWithUrl('https://example.com/notes') },
  });

  expect(containerValidated.currentReleaseNotes).toBeUndefined();
  expect(containerValidated.result?.releaseNotes?.url).toBe('https://example.com/notes');
});

test('validate should strip only the update release notes when the current notes are safe', () => {
  const containerValidated = container.validate({
    ...createValidContainer(),
    currentReleaseNotes: releaseNotesWithUrl('https://example.com/current'),
    result: { tag: '1.1.0', releaseNotes: releaseNotesWithUrl('javascript:alert(1)') },
  });

  expect(containerValidated.currentReleaseNotes?.url).toBe('https://example.com/current');
  expect(containerValidated.result?.releaseNotes).toBeUndefined();
});

test.each([
  [
    'updatePolicy.maturityMode',
    createValidContainer({
      id: 'container-invalid-maturity-mode',
      updatePolicy: { maturityMode: 'fresh' },
    }),
    'updatePolicy.maturityMode',
  ],
  [
    'updatePolicy.maturityMinAgeDays minimum',
    createValidContainer({
      id: 'container-invalid-maturity-min',
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 0 },
    }),
    'updatePolicy.maturityMinAgeDays',
  ],
  [
    'updatePolicy.maturityMinAgeDays maximum',
    createValidContainer({
      id: 'container-invalid-maturity-max',
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 366 },
    }),
    'updatePolicy.maturityMinAgeDays',
  ],
  [
    'result.releaseNotes.provider',
    createValidContainer({
      id: 'container-invalid-release-notes-provider',
      result: {
        tag: '1.1.0',
        releaseNotes: {
          title: 'v1.1.0',
          body: 'Release body',
          url: 'https://example.invalid/releases/v1.1.0',
          publishedAt: '2026-03-01T00:00:00.000Z',
          provider: 'bitbucket',
        },
      },
    }),
    'result.releaseNotes.provider',
  ],
  [
    'updateKind.kind',
    createValidContainer({
      id: 'container-invalid-update-kind',
      updateKind: {
        kind: 'build',
      },
    }),
    'updateKind.kind',
  ],
  [
    'updateKind.semverDiff',
    createValidContainer({
      id: 'container-invalid-semver-diff',
      updateKind: {
        kind: 'tag',
        semverDiff: 'build',
      },
    }),
    'updateKind.semverDiff',
  ],
  [
    'updateMaturityLevel',
    createValidContainer({
      id: 'container-invalid-update-maturity-level',
      updateMaturityLevel: 'cold',
    }),
    'updateMaturityLevel',
  ],
  [
    'details.env value type',
    createValidContainer({
      id: 'container-invalid-details-env',
      details: {
        ports: [],
        volumes: [],
        env: [{ key: 'TOKEN', value: 123 as unknown as string }],
      },
    }),
    'details.env',
  ],
])('model should reject invalid schema payloads for %s', (_label, invalidContainer, errorPath) => {
  expect(() => container.validate(invalidContainer)).toThrow(errorPath);
});

test('model should migrate legacy lookupUrl only when lookupImage is absent', () => {
  const migrated = container.validate({
    id: 'container-lookup-url',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-lookup-url',
      registry: {
        name: 'hub',
        url: 'https://hub',
        lookupUrl: 'legacy/image',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(migrated.image.registry.lookupImage).toBe('legacy/image');
  expect(migrated.image.registry.lookupUrl).toBeUndefined();

  const preserved = container.validate({
    id: 'container-lookup-image',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-lookup-image',
      registry: {
        name: 'hub',
        url: 'https://hub',
        lookupImage: 'preferred/image',
        lookupUrl: 'legacy/image',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(preserved.image.registry.lookupImage).toBe('preferred/image');
  expect(preserved.image.registry.lookupUrl).toBeUndefined();
});

test.each(['specific', 'floating'] as const)(
  'model should accept image.tag.tagPrecision=%s',
  (tagPrecision) => {
    const containerValidated = container.validate({
      id: `container-tag-precision-${tagPrecision}`,
      name: 'test',
      watcher: 'test',
      image: {
        id: `image-tag-precision-${tagPrecision}`,
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: tagPrecision === 'specific' ? '1.2.3' : 'latest',
          semver: tagPrecision === 'specific',
          tagPrecision,
        },
        digest: {
          watch: false,
        },
        architecture: 'arch',
        os: 'os',
      },
    });

    expect(containerValidated.image.tag.tagPrecision).toBe(tagPrecision);
  },
);

test('model should flag numeric version aliases as tagPinned even when tagPrecision is floating', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pinned-floating',
    name: 'test-tag-pinned-floating',
    watcher: 'test',
    image: {
      id: 'image-tag-pinned-floating',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '16-alpine',
        semver: true,
        tagPrecision: 'floating',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinned).toBe(true);
});

test('model should not flag rolling aliases as tagPinned', () => {
  const containerValidated = container.validate({
    id: 'container-tag-unpinned-latest',
    name: 'test-tag-unpinned-latest',
    watcher: 'test',
    image: {
      id: 'image-tag-unpinned-latest',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'latest',
        semver: false,
        tagPrecision: 'floating',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinned).toBe(false);
});

test('model should flag tagPinGated=true for a specific-precision tag with no include filter and no tagFamily override', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pin-gated',
    name: 'test-tag-pin-gated',
    watcher: 'test',
    image: {
      id: 'image-tag-pin-gated',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.2.3',
        semver: true,
        tagPrecision: 'specific',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinGated).toBe(true);
});

test('model should flag tagPinGated=false when includeTags is set', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pin-gated-include',
    name: 'test-tag-pin-gated-include',
    watcher: 'test',
    includeTags: '^1\\..*$',
    image: {
      id: 'image-tag-pin-gated-include',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.2.3',
        semver: true,
        tagPrecision: 'specific',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinGated).toBe(false);
});

test('model should flag tagPinGated=false when tagFamily is loose', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pin-gated-loose',
    name: 'test-tag-pin-gated-loose',
    watcher: 'test',
    tagFamily: 'loose',
    image: {
      id: 'image-tag-pin-gated-loose',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.2.3',
        semver: true,
        tagPrecision: 'specific',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinGated).toBe(false);
});

test('model should flag tagPinGated=false when tagPrecision is floating', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pin-gated-floating',
    name: 'test-tag-pin-gated-floating',
    watcher: 'test',
    image: {
      id: 'image-tag-pin-gated-floating',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'latest',
        semver: false,
        tagPrecision: 'floating',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinGated).toBe(false);
});

test('model should flag tagPinGated=false when tagPrecision is absent', () => {
  const containerValidated = container.validate({
    id: 'container-tag-pin-gated-absent-precision',
    name: 'test-tag-pin-gated-absent-precision',
    watcher: 'test',
    image: {
      id: 'image-tag-pin-gated-absent-precision',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.2.3',
        semver: true,
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
  });

  expect(containerValidated.tagPinGated).toBe(false);
});

test('model should reject invalid image.tag.tagPrecision values', () => {
  expect(() =>
    container.validate({
      id: 'container-tag-precision-invalid',
      name: 'test',
      watcher: 'test',
      image: {
        id: 'image-tag-precision-invalid',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: 'latest',
          semver: false,
          tagPrecision: 'alias',
        },
        digest: {
          watch: false,
        },
        architecture: 'arch',
        os: 'os',
      },
    }),
  ).toThrow();
});

test('model should not be validated when invalid', async () => {
  expect(() => {
    container.validate({});
  }).toThrow();
});

test('model should validate a non-empty error message', async () => {
  const containerValidated = container.validate(
    createContainerWithError('Registry request failed'),
  );
  expect(containerValidated.error).toEqual({ message: 'Registry request failed' });
});

test('model should accept details with empty env values', async () => {
  const containerValidated = container.validate({
    id: 'container-env-test',
    name: 'env-test',
    watcher: 'test',
    image: {
      id: 'image-env-test',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: {
      ports: [],
      volumes: [],
      env: [
        { key: 'NORMAL', value: 'hello' },
        { key: 'EMPTY_VALUE', value: '' },
      ],
    },
  });
  expect(containerValidated.details.env).toEqual([
    { key: 'NORMAL', value: 'hello' },
    { key: 'EMPTY_VALUE', value: '' },
  ]);
});

test('model should accept details with startedAt iso date', async () => {
  const containerValidated = container.validate({
    id: 'container-startedat-test',
    name: 'startedat-test',
    watcher: 'test',
    image: {
      id: 'image-startedat-test',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: {
      ports: [],
      volumes: [],
      env: [],
      startedAt: '2024-06-01T12:00:00.000Z',
    },
  });
  expect(containerValidated.details.startedAt).toBe('2024-06-01T12:00:00.000Z');
});

test('model should accept details without startedAt', async () => {
  const containerValidated = container.validate({
    id: 'container-no-startedat',
    name: 'no-startedat',
    watcher: 'test',
    image: {
      id: 'image-no-startedat',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: {
      ports: [],
      volumes: [],
      env: [],
    },
  });
  expect(containerValidated.details.startedAt).toBeUndefined();
});

test('model should reject details with non-ISO startedAt', async () => {
  expect(() => {
    container.validate({
      id: 'container-bad-startedat',
      name: 'bad-startedat',
      watcher: 'test',
      image: {
        id: 'image-bad-startedat',
        registry: { name: 'hub', url: 'https://hub' },
        name: 'organization/image',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        architecture: 'arch',
        os: 'os',
      },
      details: {
        ports: [],
        volumes: [],
        env: [],
        startedAt: 'not-a-date',
      },
    });
  }).toThrow('"details.startedAt" must be in iso format');
});

test('model should reject empty error message', async () => {
  expect(() => {
    container.validate(createContainerWithError(''));
  }).toThrow('ValidationError: "error.message" is not allowed to be empty');
});

describe('group policy snapshot validation', () => {
  const snapshot = {
    id: 'policy-1',
    group: 'payments',
    revision: 2,
    updatePolicy: { maturityMode: 'mature', skipTags: ['1.0.0'] },
    actions: { updateMode: 'manual', exclude: ['docker.local'] },
  };

  test('accepts a group snapshot and group as an update-policy source', () => {
    const validated = container.validate(
      createValidContainer({
        groupPolicy: snapshot,
        updatePolicy: { maturityMode: 'mature' },
        updatePolicySources: { maturityMode: 'group', skipTags: 'group' },
      }),
    );

    expect(validated.groupPolicy).toEqual(snapshot);
    expect(validated.updatePolicySources).toEqual({ maturityMode: 'group', skipTags: 'group' });
  });

  test.each([
    ['a revision below 1', { revision: 0 }],
    ['an empty group', { group: '' }],
    ['an automatic update mode', { actions: { updateMode: 'auto' } }],
    ['an out-of-range minimum age', { updatePolicy: { maturityMinAgeDays: 0 } }],
    ['a missing actions body', { actions: undefined }],
  ])('rejects a snapshot with %s', (_case, change) => {
    expect(() =>
      container.validate(createValidContainer({ groupPolicy: { ...snapshot, ...change } })),
    ).toThrow('groupPolicy');
  });

  test('rejects an unknown update-policy source', () => {
    expect(() =>
      container.validate(createValidContainer({ updatePolicySources: { skipTags: 'fleet' } })),
    ).toThrow('updatePolicySources.skipTags');
  });
});

test('validate should allow and preserve unknown future fields (forward compatibility)', () => {
  const input = {
    ...createValidContainer(),
    someFutureField: 'x',
  };
  let result: unknown;
  expect(() => {
    result = container.validate(input);
  }).not.toThrow();
  expect((result as Record<string, unknown>).someFutureField).toBe('x');
});

test.each([
  ['service-old-0123456789', true],
  ['service-old-01234567890', true],
  ['service-old-012345678', false],
  ['service-old-0123456789a', false],
  ['service-old-01234-56789', false],
  ['service-old-0123456789-extra', false],
  ['service-OLD-0123456789', false],
])('isRollbackContainerName(%s) returns %s', (name, expected) => {
  expect(container.isRollbackContainerName(name)).toBe(expected);
});

test('isRollbackContainerName rejects non-string values', () => {
  expect(container.isRollbackContainerName(undefined)).toBe(false);
  expect(container.isRollbackContainerName(null)).toBe(false);
  expect(container.isRollbackContainerName(1234567890)).toBe(false);
});

test.each([
  ['service', 'service'],
  ['service-old-0123456789', 'service'],
  ['service-old-0123456789-old-9876543210', 'service'],
  ['service-old-0123456789-old-9876543210-old-1111111111', 'service'],
  ['service-old-012345678', 'service-old-012345678'],
])('getCanonicalContainerName(%s) returns %s', (name, expected) => {
  expect(container.getCanonicalContainerName(name)).toBe(expected);
});

test('isRollbackContainer delegates to the container name matcher', () => {
  expect(container.isRollbackContainer({ name: 'service-old-0123456789' })).toBe(true);
  expect(container.isRollbackContainer({ name: 'service-old-012345678' })).toBe(false);
  expect(container.isRollbackContainer({})).toBe(false);
  expect(container.isRollbackContainer(undefined as unknown as { name?: unknown })).toBe(false);
});

test('model should flag updateAvailable when tag is different', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'x',
        semver: false,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: 'y',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
});

test('model should not flag updateAvailable when tag is equal', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'x',
        semver: false,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: 'x',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
});

// #498 canonical regression: a pinned container with an informational
// updateInsight populated must NOT look like an update. updateAvailable is
// derived solely from image/result tag+digest+created comparisons, so an
// additive result.updateInsight field must never flip it to true, and
// updateKind must stay 'unknown' — the state trigger-threshold.isThresholdReached
// and Trigger.ts's `if (!container.updateAvailable) return` gate both key off.
test('model should not flag updateAvailable when a pinned tag only has updateInsight populated (#498)', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'v1.13.3',
        semver: true,
        tagPrecision: 'specific',
      },
      digest: {
        watch: false,
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: 'v1.13.3',
      updateInsight: { tag: 'v1.46.1', kind: 'minor' },
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
  expect(containerValidated.updateKind.kind).toBe('unknown');
  expect(containerValidated.result?.updateInsight).toEqual({ tag: 'v1.46.1', kind: 'minor' });
});

test('model should reject an invalid result.updateInsight.kind value (#498)', async () => {
  expect(() =>
    container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: 'v1.13.3',
          semver: true,
          tagPrecision: 'specific',
        },
        digest: {
          watch: false,
        },
        architecture: 'arch',
        os: 'os',
      },
      result: {
        tag: 'v1.13.3',
        updateInsight: { tag: 'v1.46.1', kind: 'prerelease' },
      },
    }),
  ).toThrow();
});

function createContainerWithCandidates(updateCandidates) {
  return {
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.2.3', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: '2.0.0', updateCandidates },
  };
}

test('model should keep result.updateCandidates per update type', async () => {
  const updateCandidates = {
    patch: { tag: '1.2.4', semverDiff: 'patch' },
    minor: { tag: '1.3.0', digest: 'sha256:abc', semverDiff: 'minor' },
    major: { tag: '2.0.0', semverDiff: 'major' },
  };
  const containerValidated = container.validate(createContainerWithCandidates(updateCandidates));
  expect(containerValidated.result?.updateCandidates).toEqual(updateCandidates);
  expect(containerValidated.updateKind.semverDiff).toBe('major');
});

test('model should reject an invalid result.updateCandidates entry', async () => {
  expect(() =>
    container.validate(
      createContainerWithCandidates({ patch: { tag: '1.2.4', semverDiff: 'prerelease' } }),
    ),
  ).toThrow();
});

test('model should flag updateAvailable when digest is different', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'x',
        semver: false,
      },
      digest: {
        watch: true,
        repo: 'x',
        value: 'x',
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: 'x',
      digest: 'y',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
});

test('model should suppress tag update when remote tag is skipped', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      skipTags: ['1.0.1'],
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
  expect(containerValidated.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.0.1',
    semverDiff: 'patch',
  });
});

test('model should suppress updates when snoozed in the future', async () => {
  const snoozeUntil = new Date(Date.now() + daysToMs(1)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      snoozeUntil,
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
  expect(containerValidated.updateKind.kind).toBe('tag');
});

test('model should suppress fresh updates when maturity mode requires mature updates', async () => {
  const updateDetectedAt = new Date(Date.now() - daysToMs(2)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updateDetectedAt,
    updatePolicy: {
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });

  expect(containerValidated.updateKind.kind).toBe('tag');
  expect(containerValidated.updateAvailable).toBeFalsy();
});

test('model should suppress when maturity mode is set but updateDetectedAt is missing', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });

  expect(containerValidated.updateKind.kind).toBe('tag');
  expect(containerValidated.updateAvailable).toBeFalsy();
});

test('model should default maturityMinAgeDays to 7 when not provided', async () => {
  const updateDetectedAt = new Date(Date.now() - daysToMs(2)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updateDetectedAt,
    updatePolicy: {
      maturityMode: 'mature',
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });

  expect(containerValidated.updateKind.kind).toBe('tag');
  expect(containerValidated.updateAvailable).toBeFalsy();
});

test('model should suppress when trusted publishedAt is older than detectedAt but both within window', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-04-23T12:00:00.000Z');
    vi.setSystemTime(now);
    // detectedAt = 2 days ago, publishedAt = 4 days ago (trusted, earlier)
    // Math.min(now-4, now-2) = now-4 → age = 4 days < 7 → suppressed
    const updateDetectedAt = new Date(now.getTime() - daysToMs(2)).toISOString();
    const publishedAt = new Date(now.getTime() - daysToMs(4)).toISOString();
    const containerValidated = container.validate({
      id: 'container-trust-published',
      name: 'test',
      watcher: 'test',
      updateDetectedAt,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      image: {
        id: 'image-123456789',
        registry: { name: 'hub', url: 'https://hub' },
        name: 'organization/image',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        architecture: 'arch',
        os: 'os',
      },
      result: { tag: '1.0.1', publishedAt, publishedAtTrusted: true },
    });
    expect(containerValidated.updateAvailable).toBeFalsy();
  } finally {
    vi.useRealTimers();
  }
});

test('model should allow update when trusted publishedAt makes maturity gate pass', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-04-23T12:00:00.000Z');
    vi.setSystemTime(now);
    // updateDetectedAt is only 2 days old, but trusted publishedAt is 10 days old
    const updateDetectedAt = new Date(now.getTime() - daysToMs(2)).toISOString();
    const publishedAt = new Date(now.getTime() - daysToMs(10)).toISOString();
    const containerValidated = container.validate({
      id: 'container-trust-published-pass',
      name: 'test',
      watcher: 'test',
      updateDetectedAt,
      updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      image: {
        id: 'image-123456789',
        registry: { name: 'hub', url: 'https://hub' },
        name: 'organization/image',
        tag: { value: '1.0.0', semver: true },
        digest: { watch: false },
        architecture: 'arch',
        os: 'os',
      },
      result: { tag: '1.0.1', publishedAt, publishedAtTrusted: true },
    });
    expect(containerValidated.updateAvailable).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

test('testable_isUpdateSuppressed should use trusted publishedAt when present and earlier', () => {
  const now = Date.now();
  // detectedAt is 2 days ago, publishedAt is 10 days ago, trust is true
  // min age is 7 days → publishedAt is older → gate passes (not suppressed)
  const updateDetectedAt = new Date(now - daysToMs(2)).toISOString();
  const publishedAt = new Date(now - daysToMs(10)).toISOString();
  expect(
    container.testable_isUpdateSuppressed(
      {
        updateDetectedAt,
        result: { publishedAt, publishedAtTrusted: true },
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      },
      { kind: 'tag', remoteValue: '1.0.1', semverDiff: 'patch' },
    ),
  ).toBe(false);
});

test('testable_isUpdateSuppressed should ignore untrusted publishedAt', () => {
  const now = Date.now();
  // publishedAt is 10 days ago but trust is false → falls back to detectedAt (2 days) → suppressed
  const updateDetectedAt = new Date(now - daysToMs(2)).toISOString();
  const publishedAt = new Date(now - daysToMs(10)).toISOString();
  expect(
    container.testable_isUpdateSuppressed(
      {
        updateDetectedAt,
        result: { publishedAt, publishedAtTrusted: false },
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 7 },
      },
      { kind: 'tag', remoteValue: '1.0.1', semverDiff: 'patch' },
    ),
  ).toBe(true);
});

test('model should allow mature updates when maturity threshold has elapsed', async () => {
  const updateDetectedAt = new Date(Date.now() - daysToMs(10)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updateDetectedAt,
    updatePolicy: {
      maturityMode: 'mature',
      maturityMinAgeDays: 7,
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.1',
    },
  });

  expect(containerValidated.updateKind.kind).toBe('tag');
  expect(containerValidated.updateAvailable).toBeTruthy();
});

test('model ignores an untrusted publishedAt even when earlier than firstSeenAt (#556)', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(2)).toISOString();
    // Earlier than firstSeenAt but carries no publishedAtTrusted flag — must be
    // ignored entirely, not Math.min'd in, or the update looks artificially older.
    const publishedAt = new Date(now.getTime() - daysToMs(5)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
        publishedAt,
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(2));
    expect(containerValidated.updateMaturityLevel).toBe('hot');
  } finally {
    vi.useRealTimers();
  }
});

test('model uses a trusted publishedAt when earlier than firstSeenAt', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(2)).toISOString();
    const publishedAt = new Date(now.getTime() - daysToMs(5)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
        publishedAt,
        publishedAtTrusted: true,
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(5));
    expect(containerValidated.updateMaturityLevel).toBe('hot');
  } finally {
    vi.useRealTimers();
  }
});

test('model regression: untrusted publishedAt 45 days back no longer shrinks a 2-day-old update into "established" (#556)', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(2)).toISOString();
    const publishedAt = new Date(now.getTime() - daysToMs(45)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
        publishedAt,
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(2));
    expect(containerValidated.updateMaturityLevel).toBe('hot');
  } finally {
    vi.useRealTimers();
  }
});

test('model should classify updates older than 30 days as established', async () => {
  vi.useFakeTimers();
  try {
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(35)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(35));
    expect(containerValidated.updateMaturityLevel).toBe('established');
  } finally {
    vi.useRealTimers();
  }
});

test('model should use DD_UI_MATURITY_THRESHOLD_DAYS for hot/mature cutoff', async () => {
  const previousThreshold = process.env.DD_UI_MATURITY_THRESHOLD_DAYS;
  vi.useFakeTimers();
  try {
    process.env.DD_UI_MATURITY_THRESHOLD_DAYS = '3';
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(4)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(4));
    expect(containerValidated.updateMaturityLevel).toBe('mature');
  } finally {
    vi.useRealTimers();
    if (previousThreshold === undefined) {
      delete process.env.DD_UI_MATURITY_THRESHOLD_DAYS;
    } else {
      process.env.DD_UI_MATURITY_THRESHOLD_DAYS = previousThreshold;
    }
  }
});

test('model should use per-container updatePolicy.maturityMinAgeDays over DD_UI_MATURITY_THRESHOLD_DAYS for hot/mature cutoff', async () => {
  const previousThreshold = process.env.DD_UI_MATURITY_THRESHOLD_DAYS;
  vi.useFakeTimers();
  try {
    process.env.DD_UI_MATURITY_THRESHOLD_DAYS = '3';
    const now = new Date('2026-03-15T12:00:00.000Z');
    vi.setSystemTime(now);
    const firstSeenAt = new Date(now.getTime() - daysToMs(10)).toISOString();

    const containerValidated = container.validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      firstSeenAt,
      updatePolicy: { maturityMinAgeDays: 30 },
      image: {
        id: 'image-123456789',
        registry: {
          name: 'hub',
          url: 'https://hub',
        },
        name: 'organization/image',
        tag: {
          value: '1.0.0',
          semver: true,
        },
        digest: {
          watch: false,
          repo: undefined,
        },
        architecture: 'arch',
        os: 'os',
        created: '2021-06-12T05:33:38.440Z',
      },
      result: {
        tag: '1.0.1',
      },
    });

    expect(containerValidated.updateAge).toBe(daysToMs(10));
    expect(containerValidated.updateMaturityLevel).toBe('hot');
  } finally {
    vi.useRealTimers();
    if (previousThreshold === undefined) {
      delete process.env.DD_UI_MATURITY_THRESHOLD_DAYS;
    } else {
      process.env.DD_UI_MATURITY_THRESHOLD_DAYS = previousThreshold;
    }
  }
});

test('model should keep updateAvailable when remote tag changes past skipped value', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      skipTags: ['1.0.1'],
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '1.0.2',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
  expect(containerValidated.updateKind.remoteValue).toBe('1.0.2');
});

test('model should flag updateAvailable when created is different', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'x',
        semver: false,
      },
      digest: {
        watch: true,
        repo: 'x',
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: 'x',
      created: '2021-06-15T05:33:38.440Z',
    },
  });
  const containerEquals = container.validate({
    ...containerValidated,
  });
  const containerDifferent = container.validate({
    ...containerValidated,
  });
  containerDifferent.result.tag = 'y';
  expect(containerValidated.updateAvailable).toBeTruthy();
  expect(containerValidated.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
  expect(containerValidated.resultChanged(containerEquals)).toBeFalsy();
  expect(containerValidated.resultChanged(containerDifferent)).toBeTruthy();
});

test('model should suppress created-only update when snoozed', async () => {
  const snoozeUntil = new Date(Date.now() + daysToMs(1)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      snoozeUntil,
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'latest',
        semver: false,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: 'latest',
      created: '2021-06-15T05:33:38.440Z',
    },
  });

  expect(containerValidated.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
});

test('clearDetectedUpdateState should drop raw update state so updateAvailable becomes false', () => {
  const containerValidated = container.validate({
    id: 'container-clear-update-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-clear-update-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: true,
        value: 'sha256:old',
        repo: 'sha256:old',
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      digest: 'sha256:new',
    },
  });

  const cleared = container.validate(container.clearDetectedUpdateState(containerValidated));

  expect(cleared.result).toBeUndefined();
  expect(cleared.updateAvailable).toBe(false);
  expect(cleared.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
});

test('clearDetectedUpdateState should drop maturityGatePendingSince', () => {
  const containerValidated = container.validate({
    id: 'container-clear-maturity-pending-123456789',
    name: 'test',
    watcher: 'test',
    maturityGatePendingSince: '2026-02-24T09:15:00.000Z',
    image: {
      id: 'image-clear-maturity-pending-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: true,
        value: 'sha256:old',
        repo: 'sha256:old',
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      digest: 'sha256:new',
    },
  });

  const cleared = container.validate(container.clearDetectedUpdateState(containerValidated));

  expect(cleared.maturityGatePendingSince).toBeUndefined();
});

test('model should support transforms for links', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    transformTags: '^(\\d+\\.\\d+)-.*-(\\d+) => $1.$2',

    linkTemplate: 'https://release-${major}.${minor}.${patch}.acme.com',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.2-foo-3',
        semver: true,
      },
      digest: {},
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.2-bar-4',
    },
  });

  expect(containerValidated).toMatchObject({
    link: 'https://release-1.2.3.acme.com',
    result: {
      link: 'https://release-1.2.4.acme.com',
    },
  });
});

test('flatten should be flatten the nested properties with underscores when called', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',

    linkTemplate: 'https://release-${major}.${minor}.${patch}.acme.com',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
      created: '2021-06-12T05:33:38.440Z',
    },
    result: {
      tag: '2.0.0',
    },
  });

  expect(container.flatten(containerValidated)).toEqual({
    id: 'container-123456789',
    status: 'unknown',
    image_architecture: 'arch',
    image_created: '2021-06-12T05:33:38.440Z',
    image_digest_repo: undefined,
    image_digest_watch: false,
    image_id: 'image-123456789',
    image_name: 'organization/image',
    image_os: 'os',
    image_registry_name: 'hub',
    image_registry_url: 'https://hub',
    image_tag_semver: true,
    image_tag_value: '1.0.0',
    link: 'https://release-1.0.0.acme.com',

    link_template: 'https://release-${major}.${minor}.${patch}.acme.com',
    name: 'test',
    display_name: 'test',
    display_icon: 'mdi:docker',
    result_link: 'https://release-2.0.0.acme.com',
    result_tag: '2.0.0',
    tag_pin_gated: false,
    tag_pinned: true,
    update_available: true,
    update_kind_kind: 'tag',
    update_kind_local_value: '1.0.0',
    update_kind_remote_value: '2.0.0',
    update_kind_semver_diff: 'major',
    watcher: 'test',
    identity_key: '::test::test',
  });
});

test('casing dependency should use non-deprecated change-case package', async () => {
  const packageJsonRaw = await fs.readFile(new URL('../package.json', import.meta.url), 'utf8');
  const packageJson = JSON.parse(packageJsonRaw);

  expect(packageJson.dependencies?.['change-case']).toBeDefined();
  expect(packageJson.dependencies?.['snake-case']).toBeUndefined();
});

test('security update schemas should reuse base schema definitions', async () => {
  const source = await fs.readFile(new URL('./container.ts', import.meta.url), 'utf8');

  expect(source).not.toContain('updateScan: joi.object({');
  expect(source).not.toContain('updateSignature: joi.object({');
  expect(source).not.toContain('updateSbom: joi.object({');
});

test('fullName should build an id with watcher name & container name when called', async () => {
  expect(
    container.fullName({
      watcher: 'watcher',
      name: 'container_name',
    }),
  ).toEqual('watcher_container_name');
});

test('model should migrate legacy lookupUrl to lookupImage', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
        lookupUrl: 'https://registry-1.docker.io',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.0.0',
    },
  });

  expect(containerValidated.image.registry.lookupImage).toBe('https://registry-1.docker.io');
  expect(containerValidated.image.registry.lookupUrl).toBeUndefined();
});

test('flatten should include lookup image when configured', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
        lookupImage: 'library/nginx',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: false,
        repo: undefined,
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.0.0',
    },
  });

  expect(container.flatten(containerValidated).image_registry_lookup_image).toBe('library/nginx');
});

test('getLink should render link templates when called', async () => {
  const { testable_getLink: getLink } = container;
  expect(
    getLink(
      {
        linkTemplate: 'https://test-${major}.${minor}.${patch}.acme.com',
        image: {
          tag: {
            semver: true,
          },
        },
      },
      '10.5.2',
    ),
  ).toEqual('https://test-10.5.2.acme.com');
});

test('getLink should render undefined when template is missing', async () => {
  const { testable_getLink: getLink } = container;
  expect(getLink(undefined)).toBeUndefined();
});

test('addUpdateKindProperty should detect major update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    updateAvailable: true,
    image: {
      tag: {
        value: '1.0.0',
        semver: true,
      },
    },
    result: {
      tag: '2.0.0',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '2.0.0',
    semverDiff: 'major',
  });
});

test('addUpdateKindProperty should detect minor update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    updateAvailable: true,
    image: {
      tag: {
        value: '1.0.0',
        semver: true,
      },
    },
    result: {
      tag: '1.1.0',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.1.0',
    semverDiff: 'minor',
  });
});

test('addUpdateKindProperty should detect patch update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    updateAvailable: true,
    image: {
      tag: {
        value: '1.0.0',
        semver: true,
      },
    },
    result: {
      tag: '1.0.1',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.0.1',
    semverDiff: 'patch',
  });
});

test('addUpdateKindProperty should support transforms', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    transformTags: '^(\\d+\\.\\d+)-.*-(\\d+) => $1.$2',
    updateAvailable: true,
    image: {
      tag: {
        value: '1.2-foo-3',
        semver: true,
      },
    },
    result: {
      tag: '1.2-bar-4',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.2-foo-3',
    remoteValue: '1.2-bar-4',
    semverDiff: 'patch',
  });
});

test('addUpdateKindProperty should detect prerelease semver update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    updateAvailable: true,
    image: {
      tag: {
        value: '1.0.0-test1',
        semver: true,
      },
    },
    result: {
      tag: '1.0.0-test2',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0-test1',
    remoteValue: '1.0.0-test2',
    semverDiff: 'prerelease',
  });
});

test('addUpdateKindProperty should detect digest update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    updateAvailable: true,
    image: {
      tag: {
        value: 'latest',
        semver: false,
      },
      digest: {
        watch: true,
        value: 'sha256:123465789',
      },
    },
    result: {
      tag: 'latest',
      digest: 'sha256:987654321',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'digest',
    localValue: 'sha256:123465789',
    remoteValue: 'sha256:987654321',
    semverDiff: 'unknown',
  });
});

test('addUpdateKindProperty should return unknown when no image or result', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {};
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
});

test('addUpdateKindProperty should return unknown when no update available', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: 'image',
    result: {},
    updateAvailable: false,
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
});

test('addUpdateKindProperty should return unknown when tag.value is undefined', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: {},
      digest: { watch: false },
    },
    result: {
      tag: 'v2',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
});

test('addUpdateKindProperty should return unknown when result.tag is undefined', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: 'v1', semver: false },
      digest: { watch: false },
    },
    result: {},
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'unknown',
    semverDiff: 'unknown',
  });
});

test('model should suppress digest update when digest is in skipDigests', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      skipDigests: ['sha256:newdigest'],
    },
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'latest',
        semver: false,
      },
      digest: {
        watch: true,
        value: 'sha256:olddigest',
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: 'latest',
      digest: 'sha256:newdigest',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
  expect(containerValidated.updateKind).toEqual({
    kind: 'digest',
    localValue: 'sha256:olddigest',
    remoteValue: 'sha256:newdigest',
    semverDiff: 'unknown',
  });
});

test('model should not flag updateAvailable when digest watch is true but values match', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: 'latest',
        semver: false,
      },
      digest: {
        watch: true,
        value: 'sha256:samedigest',
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: 'latest',
      digest: 'sha256:samedigest',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
});

test('model should prefer tag update kind when both tag and digest changed with digest watch enabled', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: true,
        value: 'sha256:olddigest',
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.1.0',
      digest: 'sha256:newdigest',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
  expect(containerValidated.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.1.0',
    semverDiff: 'minor',
  });
});

test('model should flag updateAvailable when digest watch is true and tag changed even if digest matches', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: {
        name: 'hub',
        url: 'https://hub',
      },
      name: 'organization/image',
      tag: {
        value: '1.0.0',
        semver: true,
      },
      digest: {
        watch: true,
        value: 'sha256:samedigest',
      },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.1.0',
      digest: 'sha256:samedigest',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
  expect(containerValidated.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0',
    remoteValue: '1.1.0',
    semverDiff: 'minor',
  });
});

test('resultChanged should return true when other container is undefined', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'v1', semver: false },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'v1' },
  });
  expect(containerValidated.resultChanged(undefined)).toBeTruthy();
});

test('resultChanged should return true when digest differs', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'v1', semver: false },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'v1', digest: 'sha256:abc' },
  });

  const other = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'v1', semver: false },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'v1', digest: 'sha256:def' },
  });

  expect(containerValidated.resultChanged(other)).toBeTruthy();
});

test('resultChanged should return true when suggestedTag differs', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'latest', semver: false },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'latest', suggestedTag: '1.0.0' },
  });

  const other = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: 'latest', semver: false },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: { tag: 'latest', suggestedTag: '1.0.1' },
  });

  expect(containerValidated.resultChanged(other)).toBeTruthy();
});

test('getLink should use raw variable for backward compatibility', () => {
  const { testable_getLink: getLink } = container;
  expect(
    getLink(
      {
        linkTemplate: 'https://v${raw}',
        image: { tag: { semver: false } },
      },
      'mytagvalue',
    ),
  ).toEqual('https://vmytagvalue');
});

test('getLink should handle transformed tag in link', () => {
  const { testable_getLink: getLink } = container;
  expect(
    getLink(
      {
        linkTemplate: 'https://v${transformed}',
        transformTags: '^v(.*) => $1',
        image: { tag: { semver: false } },
      },
      'v1.2.3',
    ),
  ).toEqual('https://v1.2.3');
});

test('getLink should fall back to the original tag when transform regex is invalid', () => {
  const { testable_getLink: getLink } = container;
  expect(
    getLink(
      {
        linkTemplate: 'https://v${transformed}',
        transformTags: '[=>',
        image: { tag: { semver: false } },
      },
      '1.2.3',
    ),
  ).toEqual('https://v1.2.3');
});

test('getLink should handle empty prerelease', () => {
  const { testable_getLink: getLink } = container;
  const result = getLink(
    {
      linkTemplate: 'https://test-${prerelease}.acme.com',
      image: { tag: { semver: true } },
    },
    '1.0.0',
  );
  expect(result).toEqual('https://test-.acme.com');
});

test('getLink should handle unknown template vars gracefully', () => {
  const { testable_getLink: getLink } = container;
  const result = getLink(
    {
      linkTemplate: 'https://test-${unknownvar}.acme.com',
      image: { tag: { semver: false } },
    },
    '1.0.0',
  );
  expect(result).toEqual('https://test-.acme.com');
});

test('getLink leaves semver vars empty when tag is semver:true but not parseable', () => {
  const { testable_getLink: getLink } = container;
  // semver: true but 'alpine-latest' is not a valid semver string → parseSemver returns null
  const result = getLink(
    {
      linkTemplate: 'https://test-${major}.${minor}.${patch}.acme.com',
      image: { tag: { semver: true } },
    },
    'alpine-latest',
  );
  expect(result).toEqual('https://test-...acme.com');
});

test('model should handle non-semver tag update', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: 'latest', semver: false },
    },
    result: {
      tag: 'stable',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: 'latest',
    remoteValue: 'stable',
    semverDiff: 'unknown',
  });
});

test('model should handle premajor semver diff', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: '1.0.0-alpha.1', semver: true },
    },
    result: {
      tag: '2.0.0-alpha.1',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind.semverDiff).toBe('major');
});

test('model should handle preminor semver diff', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: '1.0.0-alpha.1', semver: true },
    },
    result: {
      tag: '1.1.0-alpha.1',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind.semverDiff).toBe('minor');
});

test('model should return false for updateAvailable when no result', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
  });
  expect(containerValidated.updateAvailable).toBeFalsy();
  expect(containerValidated.updateKind.kind).toBe('unknown');
});

test('model should return false for updateAvailable when no image', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    result: { tag: 'v2' },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind.kind).toBe('unknown');
});

test('model should not suppress update when snoozeUntil is in the past', async () => {
  const pastSnooze = new Date(Date.now() - daysToMs(1)).toISOString();
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      snoozeUntil: pastSnooze,
    },
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.0.1',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
});

test('model should not suppress update when snoozeUntil is invalid', async () => {
  const containerValidated = container.validate({
    id: 'container-123456789',
    name: 'test',
    watcher: 'test',
    updatePolicy: {
      snoozeUntil: '2021-06-12T05:33:38.440Z',
    },
    image: {
      id: 'image-123456789',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    result: {
      tag: '1.0.1',
    },
  });
  expect(containerValidated.updateAvailable).toBeTruthy();
});

test('getLink should return undefined when container is null', () => {
  const { testable_getLink: getLink } = container;
  expect(getLink(null, '1.0.0')).toBeUndefined();
});

test('getLink should return undefined when linkTemplate is missing', () => {
  const { testable_getLink: getLink } = container;
  expect(getLink({ image: { tag: { semver: false } } }, '1.0.0')).toBeUndefined();
});

test('model should handle prepatch semver diff', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: '1.0.0-alpha.1', semver: true },
    },
    result: {
      tag: '1.0.1-alpha.1',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind.semverDiff).toBe('patch');
});

test('model should handle semver diff returning null (same version)', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  // Same semver but different raw tags (e.g. through transform)
  const containerObject = {
    transformTags: '^v(.*) => $1',
    image: {
      tag: { value: 'v1.0.0', semver: true },
    },
    result: {
      tag: '1.0.0', // different raw but same after transform
    },
  };
  addUpdateKindProperty(containerObject);
  // Tags are different (v1.0.0 vs 1.0.0) so kind=tag, but after transform
  // both are 1.0.0, so no tag update
  expect(containerObject.updateKind.kind).toBe('unknown');
});

test('model should handle digest watch mode with matching digests returning unknown update kind', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: 'latest', semver: false },
      digest: {
        watch: true,
        value: 'sha256:same',
      },
    },
    result: {
      tag: 'latest',
      digest: 'sha256:same',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind.kind).toBe('unknown');
});

test('model should keep semverDiff unknown when semver diff cannot be classified', async () => {
  const { testable_addUpdateKindProperty: addUpdateKindProperty } = container;
  const containerObject = {
    image: {
      tag: { value: '1.0.0+build1', semver: true },
    },
    result: {
      tag: '1.0.0+build2',
    },
  };
  addUpdateKindProperty(containerObject);
  expect(containerObject.updateKind).toEqual({
    kind: 'tag',
    localValue: '1.0.0+build1',
    remoteValue: '1.0.0+build2',
    semverDiff: 'unknown',
  });
});

test('testable_getRawTagUpdate should return unknown when image/result are missing', () => {
  expect(container.testable_getRawTagUpdate({})).toEqual({
    kind: 'unknown',
    localValue: undefined,
    remoteValue: undefined,
    semverDiff: 'unknown',
  });
});

test('testable_getRawDigestUpdate should return unknown when image/result are missing', () => {
  expect(container.testable_getRawDigestUpdate({})).toEqual({
    kind: 'unknown',
    localValue: undefined,
    remoteValue: undefined,
    semverDiff: 'unknown',
  });
});

test('addLinkProperty should fallback to empty result tag when result tag is missing', () => {
  const containerObject = {
    linkTemplate: 'https://release/${transformed}',
    image: {
      tag: {
        value: '1.0.0',
        semver: false,
      },
    },
    result: {},
  };

  container.testable_addLinkProperty(containerObject);
  expect(containerObject.result.link).toBe('https://release/');
});

test('getLink should expose prerelease token when semver has prerelease parts', () => {
  const link = container.testable_getLink(
    {
      linkTemplate: 'https://release/${prerelease}',
      image: {
        tag: {
          semver: true,
        },
      },
    },
    '1.2.3-rc.1',
  );
  expect(link).toBe('https://release/rc');
});

test('addLinkProperty should skip result link definition when container.result is missing', () => {
  const containerObject = {
    linkTemplate: 'https://release/${transformed}',
    image: {
      tag: {
        value: '1.0.0',
        semver: false,
      },
    },
  };

  container.testable_addLinkProperty(containerObject);
  expect(containerObject.link).toBe('https://release/1.0.0');
  expect(containerObject.result).toBeUndefined();
});

test('model should validate security update schemas', async () => {
  const containerValidated = container.validate(
    createContainerWithSecurity({
      updateScan: {
        scanner: 'trivy',
        image: 'organization/image:1.0.1',
        imageDigest: 'sha256:current',
        scannedAt: '2026-03-04T12:00:00.000Z',
        status: 'blocked',
        blockSeverities: ['CRITICAL', 'HIGH'],
        blockingCount: 2,
        summary: {
          unknown: 1,
          low: 2,
          medium: 3,
          high: 4,
          critical: 5,
        },
        vulnerabilities: [{ id: 'CVE-2026-0001', severity: 'CRITICAL' }],
        relativeGate: {
          decision: 'passed',
          reason: 'no-worse-than-current',
          currentSummary: {
            unknown: 1,
            low: 2,
            medium: 3,
            high: 4,
            critical: 5,
          },
        },
      },
      updateSignature: {
        verifier: 'cosign',
        image: 'organization/image:1.0.1',
        verifiedAt: '2026-03-04T12:05:00.000Z',
        status: 'verified',
        keyless: true,
        signatures: 1,
      },
      updateSbom: {
        generator: 'trivy',
        image: 'organization/image:1.0.1',
        generatedAt: '2026-03-04T12:10:00.000Z',
        status: 'generated',
        formats: ['spdx-json', 'cyclonedx-json'],
        documents: {
          'spdx-json': { spdxVersion: 'SPDX-2.3' },
        },
      },
    }),
  );

  expect(containerValidated.security?.updateScan?.summary).toEqual({
    unknown: 1,
    low: 2,
    medium: 3,
    high: 4,
    critical: 5,
  });
  expect(containerValidated.security?.updateScan?.imageDigest).toBe('sha256:current');
  expect(containerValidated.security?.updateScan?.relativeGate).toEqual({
    decision: 'passed',
    reason: 'no-worse-than-current',
    currentSummary: {
      unknown: 1,
      low: 2,
      medium: 3,
      high: 4,
      critical: 5,
    },
  });
  expect(containerValidated.security?.updateSignature?.status).toBe('verified');
  expect(containerValidated.security?.updateSbom?.formats).toEqual(['spdx-json', 'cyclonedx-json']);
});

test.each(['grype', 'both'])('model should validate %s scan records', (scanner) => {
  const validated = container.validate(
    createContainerWithSecurity({
      scan: {
        scanner,
        image: 'organization/image:1.0.1',
        scannedAt: '2026-07-12T12:00:00.000Z',
        status: 'blocked',
        blockSeverities: ['CRITICAL'],
        blockingCount: 1,
        summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
        vulnerabilities: [
          {
            id: 'CVE-2026-0001',
            severity: 'CRITICAL',
            scanners: scanner === 'both' ? ['grype', 'trivy'] : ['grype'],
          },
        ],
      },
    }),
  );

  expect(validated.security?.scan?.scanner).toBe(scanner);
  expect(validated.security?.scan?.vulnerabilities[0].scanners).toContain('grype');
});

test.each(['trivy', 'syft'])('model should validate %s SBOM document references', (generator) => {
  const validated = container.validate(
    createContainerWithSecurity({
      sbom: {
        generator,
        image: 'organization/image:1.0.1',
        subjectDigest: 'sha256:abc',
        generatedAt: '2026-07-12T12:00:00.000Z',
        status: 'generated',
        formats: ['spdx-json'],
        documentRefs: {
          'spdx-json': {
            key: `sbom/${'a'.repeat(64)}/spdx-json.json`,
            sha256: 'b'.repeat(64),
            bytes: 123,
          },
        },
      },
    }),
  );

  expect(validated.security?.sbom?.generator).toBe(generator);
  expect(validated.security?.sbom?.documentRefs?.['spdx-json']?.bytes).toBe(123);
});

test('model should validate content-addressed SBOM document references', () => {
  const validated = container.validate(
    createContainerWithSecurity({
      sbom: {
        generator: 'trivy',
        image: 'organization/image:1.0.1',
        subjectDigest: `sha256:${'a'.repeat(64)}`,
        generatedAt: '2026-07-13T15:24:28.934Z',
        status: 'generated',
        formats: ['spdx-json'],
        documentRefs: {
          'spdx-json': {
            key: `sbom/${'b'.repeat(64)}/${'c'.repeat(64)}/spdx-json.json`,
            sha256: 'c'.repeat(64),
            bytes: 456,
          },
        },
      },
    }),
  );

  expect(validated.security?.sbom?.documentRefs?.['spdx-json']?.bytes).toBe(456);
});

test('model should reject invalid updateScan schema payloads', async () => {
  expect(() => {
    container.validate(
      createContainerWithSecurity({
        updateScan: {
          scanner: 'trivy',
          image: 'organization/image:1.0.1',
          scannedAt: '2026-03-04T12:00:00.000Z',
          status: 'blocked',
          blockSeverities: ['CRITICAL'],
          blockingCount: -1,
          summary: {
            unknown: 0,
            low: 0,
            medium: 0,
            high: 1,
            critical: 1,
          },
          vulnerabilities: [{ id: 'CVE-2026-0001', severity: 'CRITICAL' }],
        },
      }),
    );
  }).toThrow('security.updateScan.blockingCount');
});

test('model should reject invalid updateSignature schema payloads', async () => {
  expect(() => {
    container.validate(
      createContainerWithSecurity({
        updateSignature: {
          verifier: 'cosign',
          image: 'organization/image:1.0.1',
          verifiedAt: '2026-03-04T12:05:00.000Z',
          status: 'pending',
          keyless: true,
          signatures: 1,
        },
      }),
    );
  }).toThrow('security.updateSignature.status');
});

test('model should reject invalid updateSbom schema payloads', async () => {
  expect(() => {
    container.validate(
      createContainerWithSecurity({
        updateSbom: {
          generator: 'trivy',
          image: 'organization/image:1.0.1',
          generatedAt: '2026-03-04T12:10:00.000Z',
          status: 'generated',
          formats: ['spdx-json', 'cyclonedx-xml'],
          documents: {
            'spdx-json': { spdxVersion: 'SPDX-2.3' },
          },
        },
      }),
    );
  }).toThrow('security.updateSbom.formats');
});

test('identityKey: derives from agent::watcher::name when no compose labels present', () => {
  const validated = container.validate(createValidContainer({ agent: 'local' }));
  expect(validated.identityKey).toBe('local::test::test');
});

test('identityKey: omits agent prefix when agent is absent', () => {
  const validated = container.validate(createValidContainer());
  expect(validated.identityKey).toBe('::test::test');
});

test('identityKey: prefers compose project + service when labels are present (#289)', () => {
  const validated = container.validate(
    createValidContainer({
      agent: 'local',
      labels: {
        'com.docker.compose.project': 'media',
        'com.docker.compose.service': 'pi-hole',
      },
    }),
  );
  expect(validated.identityKey).toBe('local::test::compose:media/pi-hole');
});

test('identityKey: same-name siblings from different compose projects get distinct keys (#289)', () => {
  const mediaPihole = container.validate(
    createValidContainer({
      id: 'pihole-media',
      name: 'pi-hole',
      agent: 'local',
      labels: {
        'com.docker.compose.project': 'media',
        'com.docker.compose.service': 'pi-hole',
      },
    }),
  );
  const servicesPihole = container.validate(
    createValidContainer({
      id: 'pihole-services',
      name: 'pi-hole',
      agent: 'local',
      labels: {
        'com.docker.compose.project': 'services',
        'com.docker.compose.service': 'pi-hole',
      },
    }),
  );
  expect(mediaPihole.identityKey).not.toBe(servicesPihole.identityKey);
});

test('identityKey: same-name siblings as distinct services in one project get distinct keys', () => {
  const a = container.validate(
    createValidContainer({
      id: 'a',
      name: 'pi-hole-1',
      labels: {
        'com.docker.compose.project': 'home',
        'com.docker.compose.service': 'pi-hole-primary',
      },
    }),
  );
  const b = container.validate(
    createValidContainer({
      id: 'b',
      name: 'pi-hole-2',
      labels: {
        'com.docker.compose.project': 'home',
        'com.docker.compose.service': 'pi-hole-secondary',
      },
    }),
  );
  expect(a.identityKey).not.toBe(b.identityKey);
});

test('identityKey: survives container recreate (id changes, compose labels stable)', () => {
  const labels = {
    'com.docker.compose.project': 'media',
    'com.docker.compose.service': 'pi-hole',
  };
  const before = container.validate(
    createValidContainer({ id: 'old-id', name: 'pi-hole', labels }),
  );
  const after = container.validate(createValidContainer({ id: 'new-id', name: 'pi-hole', labels }));
  expect(before.identityKey).toBe(after.identityKey);
});

test('identityKey: ignores partial compose labels and falls back to name-based key', () => {
  const onlyProject = container.validate(
    createValidContainer({ labels: { 'com.docker.compose.project': 'media' } }),
  );
  const onlyService = container.validate(
    createValidContainer({ labels: { 'com.docker.compose.service': 'pi-hole' } }),
  );
  expect(onlyProject.identityKey).toBe('::test::test');
  expect(onlyService.identityKey).toBe('::test::test');
});

test('identityKey: stored value is replaced by the freshly derived value on validate', () => {
  const validated = container.validate(
    createValidContainer({ identityKey: 'stale-leftover-key', agent: 'local' }),
  );
  expect(validated.identityKey).toBe('local::test::test');
});

test('deriveContainerIdentityKey returns undefined when watcher is missing', () => {
  expect(
    container.deriveContainerIdentityKey({ name: 'nginx', watcher: '' } as never),
  ).toBeUndefined();
});

test('deriveContainerIdentityKey returns undefined when name is missing', () => {
  expect(
    container.deriveContainerIdentityKey({ name: '', watcher: 'local' } as never),
  ).toBeUndefined();
});

// These tests exercise the pre-existing `getContainerIdentityKey` function in model/container.ts.
// The `::` separator here is part of the identity-key format, not the store `toCacheKey`
// separator change (which lives in store/container.ts and is covered by the store test suite).
test('getContainerIdentityKey returns undefined when identity is undefined', () => {
  expect(container.getContainerIdentityKey(undefined as never)).toBeUndefined();
});

test('getContainerIdentityKey returns undefined when watcher is empty string', () => {
  expect(container.getContainerIdentityKey({ watcher: '', name: 'nginx' })).toBeUndefined();
});

test('getContainerIdentityKey returns undefined when name is empty string', () => {
  expect(container.getContainerIdentityKey({ watcher: 'docker', name: '' })).toBeUndefined();
});

test('getContainerIdentityKey returns key with agent prefix when agent is set', () => {
  expect(
    container.getContainerIdentityKey({ agent: 'remote', watcher: 'docker', name: 'nginx' }),
  ).toBe('remote::docker::nginx');
});

test('getContainerIdentityKey returns key without agent prefix when agent is absent', () => {
  expect(container.getContainerIdentityKey({ watcher: 'docker', name: 'nginx' })).toBe(
    '::docker::nginx',
  );
});

test('deriveContainerIdRetentionKey keys on the Docker id so an identity change can match', () => {
  expect(
    container.deriveContainerIdRetentionKey({
      id: 'abc123',
      name: 'nginx',
      watcher: 'local',
    } as never),
  ).toBe('id::abc123');
});

test('deriveContainerIdRetentionKey returns undefined when the id is missing', () => {
  expect(container.deriveContainerIdRetentionKey({ id: '' } as never)).toBeUndefined();
});

describe('locally built image base image updates', () => {
  function localBuild(isLocalImage: boolean | undefined) {
    const input = createValidContainer({ result: { tag: '1.26.0' } });
    Object.assign(input.image, { isLocalImage });
    input.image.tag.value = '1.25.0';
    return container.validate(input);
  }

  test('flags a tag update on a locally built image as a base image update', () => {
    const validated = localBuild(true);
    expect(validated.updateKind).toEqual({
      kind: 'tag',
      baseImage: true,
      localValue: '1.25.0',
      remoteValue: '1.26.0',
      semverDiff: 'minor',
    });
    expect(container.isLocalBuildContainer(validated)).toBe(true);
  });

  test('leaves the update kind of a registry-backed image unchanged', () => {
    const validated = localBuild(false);
    expect(validated.updateKind).toEqual({
      kind: 'tag',
      localValue: '1.25.0',
      remoteValue: '1.26.0',
      semverDiff: 'minor',
    });
    expect(container.isLocalBuildContainer(validated)).toBe(false);
    expect(container.isLocalBuildContainer(undefined)).toBe(false);
  });
});

describe('file-sourced containers', () => {
  function validateWithId(id: string, extra: Record<string, unknown> = {}) {
    return container.validate({ ...createContainerWithError('x'), id, ...extra });
  }

  test('derives source from the synthetic id prefix', () => {
    const fileContainer = validateWithId(`${container.FILE_CONTAINER_ID_PREFIX}0123456789abcdef`);

    expect(fileContainer.source).toBe('file');
    expect(container.isFileSourcedContainer(fileContainer)).toBe(true);
  });

  test('leaves a Docker container without a source, even when one is supplied', () => {
    const dockerContainer = validateWithId('0123456789abcdef', { source: 'file' });

    expect(dockerContainer.source).toBeUndefined();
    expect(Object.hasOwn(dockerContainer, 'source')).toBe(false);
    expect(container.isFileSourcedContainer(dockerContainer)).toBe(false);
  });

  test('isFileSourcedContainer tolerates missing and non-string ids', () => {
    expect(container.isFileSourcedContainer(undefined)).toBe(false);
    expect(container.isFileSourcedContainer(null)).toBe(false);
    expect(container.isFileSourcedContainer({ id: 42 })).toBe(false);
  });
});

test('model should accept details with GPU vendors', async () => {
  const containerValidated = container.validate({
    id: 'container-startedat-test',
    name: 'startedat-test',
    watcher: 'test',
    image: {
      id: 'image-startedat-test',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: {
      ports: [],
      volumes: [],
      env: [],
      gpuVendors: ['NVIDIA', 'AMD'],
    },
  });
  expect(containerValidated.details.gpuVendors).toEqual(['NVIDIA', 'AMD']);
});

test('model should accept the container whose network is used', () => {
  const containerValidated = container.validate({
    id: 'container-namespace-test',
    name: 'namespace-test',
    watcher: 'test',
    image: {
      id: 'image-namespace-test',
      registry: { name: 'hub', url: 'https://hub' },
      name: 'organization/image',
      tag: { value: '1.0.0', semver: true },
      digest: { watch: false },
      architecture: 'arch',
      os: 'os',
    },
    details: { ports: [], volumes: [], env: [], networks: [], networkParent: 'abc123' },
  });
  expect(containerValidated.details.networkParent).toBe('abc123');
});
