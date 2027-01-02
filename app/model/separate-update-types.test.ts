import { beforeEach, describe, expect, test } from 'vitest';
import { recordScannerProvenance, resetScannerProvenance } from '../security/provenance.js';
import { computeUpdateCandidates, stampCandidateFirstSeen } from '../tag/update-candidates.js';
import { getTagCandidates } from '../watchers/providers/docker/tag-candidates.js';
import { validate } from './container.js';
import {
  applySeparateUpdateTypes,
  isSeparateUpdateTypesEnabled,
  selectCandidateWithinThreshold,
} from './separate-update-types.js';

const allCandidates = {
  patch: { tag: '1.2.9', semverDiff: 'patch' },
  minor: { tag: '1.5.0', digest: 'sha256:minor', semverDiff: 'minor' },
  major: { tag: '3.0.0', semverDiff: 'major' },
};

function createContainer(overrides: Record<string, unknown> = {}, result: object = {}) {
  return validate({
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
    result: {
      tag: '3.0.0',
      digest: 'sha256:primary',
      created: '2026-04-01T00:00:00.000Z',
      updateCandidates: allCandidates,
      ...result,
    },
    ...overrides,
  } as never);
}

describe('isSeparateUpdateTypesEnabled', () => {
  test('is true only for an explicit true', () => {
    expect(isSeparateUpdateTypesEnabled(undefined)).toBe(false);
    expect(isSeparateUpdateTypesEnabled({})).toBe(false);
    expect(isSeparateUpdateTypesEnabled({ configuration: { separateupdatetypes: false } })).toBe(
      false,
    );
    expect(isSeparateUpdateTypesEnabled({ configuration: { separateupdatetypes: true } })).toBe(
      true,
    );
  });
});

describe('selectCandidateWithinThreshold', () => {
  test('keeps the container when the primary reaches the threshold', () => {
    const container = createContainer();
    expect(selectCandidateWithinThreshold(container, 'all')).toBe(container);
    expect(selectCandidateWithinThreshold(container, 'major')).toBe(container);
  });

  test('offers the minor candidate when the threshold excludes a major primary', () => {
    const container = createContainer();
    const selected = selectCandidateWithinThreshold(container, 'minor');
    expect(selected).not.toBe(container);
    expect(selected.result?.tag).toBe('1.5.0');
    expect(selected.result?.digest).toBe('sha256:minor');
    expect(selected.result?.created).toBeUndefined();
    expect(selected.updateKind).toEqual({
      kind: 'tag',
      localValue: '1.2.3',
      remoteValue: '1.5.0',
      semverDiff: 'minor',
    });
    expect(selected.updateAvailable).toBe(true);
    expect(selected.result?.updateCandidates).toEqual(allCandidates);
    // The original is untouched.
    expect(container.result?.tag).toBe('3.0.0');
  });

  test('offers the patch candidate under a patch threshold without carrying the primary digest', () => {
    const selected = selectCandidateWithinThreshold(createContainer(), 'patch');
    expect(selected.result?.tag).toBe('1.2.9');
    expect(selected.result).not.toHaveProperty('digest');
    expect(selected.updateKind?.semverDiff).toBe('patch');
  });

  test('uses the minor-only threshold to pick exactly the minor candidate', () => {
    const selected = selectCandidateWithinThreshold(createContainer(), 'minor-only');
    expect(selected.result?.tag).toBe('1.5.0');
  });

  test('falls back to the next type when the preferred one is missing or skipped', () => {
    const container = createContainer(
      { updatePolicy: { skipTags: ['1.5.0'] } },
      { updateCandidates: { patch: allCandidates.patch, minor: allCandidates.minor } },
    );
    // Primary is still 3.0.0 (a major), so the minor is skipped and the patch is chosen.
    expect(selectCandidateWithinThreshold(container, 'minor').result?.tag).toBe('1.2.9');
  });

  test('keeps the container when no candidate fits the threshold', () => {
    const container = createContainer({}, { updateCandidates: { major: allCandidates.major } });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('keeps the container without candidates', () => {
    const container = createContainer({}, { updateCandidates: undefined });
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('keeps a container that has no tag update', () => {
    const digestOnly = createContainer(
      { image: { ...createContainer().image, digest: { watch: true, value: 'sha256:old' } } },
      { tag: '1.2.3', digest: 'sha256:new' },
    );
    expect(digestOnly.updateKind.kind).toBe('digest');
    expect(selectCandidateWithinThreshold(digestOnly, 'minor')).toBe(digestOnly);
  });

  describe('a primary held by its version-specific minimum age', () => {
    const age = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

    function agingPrimary(patchDays: number, policy: object = {}, patch: object = {}) {
      return createContainer(
        {
          labels: {
            'dd.updatePolicy.maturityMinAgeDaysMajor': '30',
            'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
          },
          updatePolicy: { maturityMode: 'mature', ...policy },
          updateDetectedAt: age(8),
        },
        {
          updateCandidates: {
            ...allCandidates,
            patch: { ...allCandidates.patch, firstSeenAt: age(patchDays), ...patch },
          },
        },
      );
    }

    test('selects a mature patch and keeps the original primary held', () => {
      const container = agingPrimary(8);
      expect(container.updateAvailable).toBe(false);
      expect(selectCandidateWithinThreshold(container, 'patch').result?.tag).toBe('1.2.9');
      expect(selectCandidateWithinThreshold(container, 'all')).toBe(container);
      expect(container.result?.tag).toBe('3.0.0');
    });

    test('keeps a young patch held on its own clock', () => {
      const container = agingPrimary(1);
      expect(selectCandidateWithinThreshold(container, 'patch')).toBe(container);
    });

    test.each([
      ['release-1.2.3-rc.2', 3, 'release-2.0.0-rc.1', 'major'],
      ['release-1.2.3-rc.2', 14, 'release-1.2.3-rc.2', 'prerelease'],
      ['release-1.2.4-rc.1', 2, 'release-1.2.4-rc.1', 'patch'],
    ])('evaluates watcher candidate %s at age %i', (tag, days, selectedTag, diff) => {
      const image = createContainer().image;
      const major = 'release-2.0.0-rc.1';
      const overrides = {
        image: { ...image, tag: { ...image.tag, value: 'release-1.2.3-rc.1' } },
        transformTags: '^release-(.*)$ => $1',
        tagFamily: 'loose',
        labels: {
          'dd.updatePolicy.maturityMinAgeDaysMajor': '30',
          'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
        },
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 14 },
        updatePolicySources: { maturityMinAgeDays: 'label' },
        updateDetectedAt: age(days),
      };
      const running = createContainer(overrides);
      const { tags } = getTagCandidates(running, [running.image.tag.value, tag, major], {
        warn: () => {},
      });
      expect(tags).toEqual([major, tag]);
      const candidates = computeUpdateCandidates(
        tags,
        running.image.tag.value,
        running.transformTags,
      );
      expect(candidates?.patch?.tag).toBe(tag);
      const report = createContainer(overrides, {
        tag: tags[0],
        updateCandidates: stampCandidateFirstSeen(undefined, candidates ?? {}, age(days)),
      });
      expect(report.updateAvailable).toBe(false);
      const selected = selectCandidateWithinThreshold(report, 'patch');
      expect(selected.result?.tag).toBe(selectedTag);
      expect(selected.updateKind.semverDiff).toBe(diff);
      expect(selected.updateAvailable).toBe(selectedTag !== major);
    });

    test.each([
      { snoozeUntil: '2999-01-01T00:00:00.000Z' },
      { skipTags: ['3.0.0'] },
      { skipTags: ['1.2.9'] },
      { maturitySkipReleases: 1 },
      { maturityMinAgeDays: 15 },
    ])('keeps the primary with another policy restriction %j', (policy) => {
      const container = agingPrimary(40, policy, {
        releaseMaturity: { version: '1.2.9', family: '1', earlierReleases: 1 },
      });
      expect(selectCandidateWithinThreshold(container, 'patch')).toBe(container);
    });

    test('keeps a patch with the same delay as the withheld primary', () => {
      const container = agingPrimary(40);
      container.labels!['dd.updatePolicy.maturityMinAgeDaysPatch'] = '30';
      expect(selectCandidateWithinThreshold(container, 'patch')).toBe(container);
    });
  });

  test('keeps a container whose update is suppressed', () => {
    const snoozed = createContainer({ updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' } });
    expect(snoozed.updateAvailable).toBe(false);
    expect(selectCandidateWithinThreshold(snoozed, 'minor')).toBe(snoozed);
  });
});

describe('applySeparateUpdateTypes', () => {
  test('does nothing when the trigger did not opt in', () => {
    const container = createContainer();
    expect(applySeparateUpdateTypes(container, { configuration: { threshold: 'minor' } })).toBe(
      container,
    );
  });

  test('selects within the trigger threshold when it opted in', () => {
    const container = createContainer();
    const selected = applySeparateUpdateTypes(container, {
      configuration: { separateupdatetypes: true, threshold: 'MINOR' },
    });
    expect(selected.result?.tag).toBe('1.5.0');
  });

  test('defaults the threshold to all, which the primary always reaches', () => {
    const container = createContainer();
    expect(
      applySeparateUpdateTypes(container, { configuration: { separateupdatetypes: true } }),
    ).toBe(container);
    expect(applySeparateUpdateTypes(container, { configuration: {} } as never)).toBe(container);
    expect(applySeparateUpdateTypes(container, undefined)).toBe(container);
  });
});

describe('security fast lane on a selected candidate', () => {
  const RUN = `sha256:${'a'.repeat(64)}`;
  const PRIMARY = `sha256:${'b'.repeat(64)}`;
  const MINOR = `sha256:${'c'.repeat(64)}`;
  const MINOR_INDEX = `sha256:${'e'.repeat(64)}`;
  const PROVENANCE = { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01' } as const;

  beforeEach(() => {
    resetScannerProvenance();
    recordScannerProvenance(PROVENANCE);
  });

  const runningScan = {
    provenance: [PROVENANCE],
    scanner: 'trivy',
    image: `repo/app@${RUN}`,
    scannedRef: `repo/app@${RUN}`,
    imageDigest: RUN,
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'blocked',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 0,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 0 },
    vulnerabilities: [],
    severityIds: { critical: ['CVE-1'], high: [] },
  };
  const scanOf = (digest: string) => ({
    ...runningScan,
    image: `repo/app@${digest}`,
    scannedRef: `repo/app@${digest}`,
    imageDigest: digest,
    scannedAt: '2026-01-02T00:00:00.000Z',
    status: 'passed',
    severityIds: { critical: [], high: [] },
  });

  function createFastLaneContainer(updateScanDigest: string) {
    const base = createContainer();
    return createContainer(
      {
        labels: { 'dd.security.fastlane': 'true' },
        image: { ...base.image, digest: { watch: false, value: RUN } },
        security: { scan: runningScan, updateScan: scanOf(updateScanDigest) },
      },
      {
        digest: PRIMARY,
        updateCandidates: {
          ...allCandidates,
          minor: { tag: '1.5.0', digest: MINOR, indexDigest: MINOR_INDEX, semverDiff: 'minor' },
        },
      },
    );
  }

  test('carries the index digest recorded with the candidate', () => {
    const selected = selectCandidateWithinThreshold(createFastLaneContainer(PRIMARY), 'minor');
    expect(selected.result?.tag).toBe('1.5.0');
    expect(selected.result?.digest).toBe(MINOR);
    expect(selected.result?.indexDigest).toBe(MINOR_INDEX);
  });

  test('leaves the index digest off when the candidate has none', () => {
    const selected = selectCandidateWithinThreshold(createContainer(), 'minor');
    expect(selected.result).not.toHaveProperty('indexDigest');
  });

  test('does not hand the primary candidate fast lane to another candidate', () => {
    const container = createFastLaneContainer(PRIMARY);
    expect(container.securityFastLane?.fixedCount).toBe(1);
    const selected = selectCandidateWithinThreshold(container, 'minor');
    expect(selected.securityFastLane).toBeUndefined();
    // The original keeps its own verdict.
    expect(container.securityFastLane?.fixedCount).toBe(1);
  });

  test('evaluates the selected candidate with the guards, against its own scan', () => {
    const container = createFastLaneContainer(MINOR);
    expect(container.securityFastLane).toBeUndefined();
    const selected = selectCandidateWithinThreshold(container, 'minor');
    expect(selected.result?.digest).toBe(MINOR);
    expect(selected.securityFastLane?.fixedCount).toBe(1);
  });

  test('a snooze lifted for the primary candidate still holds a candidate that is not fast-laned', () => {
    const snoozed = { updatePolicy: { snoozeUntil: '2999-01-01T00:00:00.000Z' } };
    const base = createFastLaneContainer(PRIMARY);
    const container = createContainer(
      {
        labels: base.labels,
        image: base.image,
        security: base.security,
        ...snoozed,
      },
      { digest: PRIMARY, updateCandidates: base.result?.updateCandidates },
    );
    // The primary's fast lane lifts the snooze, so the container reads as available.
    expect(container.securityFastLane?.fixedCount).toBe(1);
    expect(container.updateAvailable).toBe(true);

    // The minor candidate was never scanned, so nothing lifts the snooze for it.
    const selected = selectCandidateWithinThreshold(container, 'minor');
    expect(selected.result?.tag).not.toBe('1.5.0');
    expect(selected.updateAvailable).toBe(true);
    expect(selected).toBe(container);
  });

  test('a snooze lifted for the primary still holds a candidate that carries its own release evidence', () => {
    const base = createFastLaneContainer(PRIMARY);
    const candidates = base.result?.updateCandidates as Record<string, object>;
    const container = createContainer(
      {
        labels: base.labels,
        image: base.image,
        security: base.security,
        updatePolicy: {
          snoozeUntil: '2999-01-01T00:00:00.000Z',
          maturityMode: 'mature',
          maturityMinAgeDays: 1,
          maturitySkipReleases: 1,
        },
        updateDetectedAt: '2020-01-01T00:00:00.000Z',
      },
      {
        digest: PRIMARY,
        releaseMaturity: { version: '3.0.0', family: '3', earlierReleases: 1 },
        updateCandidates: {
          ...candidates,
          minor: {
            ...candidates.minor,
            releaseMaturity: { version: '1.5.0', family: '1', earlierReleases: 1 },
          },
        },
      },
    );
    expect(container.updateAvailable).toBe(true);
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  test('a selected candidate that is not fast-laned is not offered while the maturity gate holds it', () => {
    const base = createFastLaneContainer(PRIMARY);
    const container = createContainer(
      {
        labels: base.labels,
        image: base.image,
        security: base.security,
        updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: 30 },
        updateDetectedAt: new Date().toISOString(),
      },
      { digest: PRIMARY, updateCandidates: base.result?.updateCandidates },
    );
    expect(container.securityFastLane?.fixedCount).toBe(1);
    expect(container.updateAvailable).toBe(true);
    expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
  });

  describe('release-count maturity on the selected candidate', () => {
    const evidence = (earlierReleases: number) => ({
      version: '1.5.0',
      family: '1',
      earlierReleases,
    });
    const aged = '2020-01-01T00:00:00.000Z';

    function createCounting(minor: Record<string, unknown>, policy: Record<string, unknown> = {}) {
      return createContainer(
        {
          updateDetectedAt: aged,
          updatePolicy: {
            maturityMode: 'mature',
            maturityMinAgeDays: 1,
            maturitySkipReleases: 1,
            ...policy,
          },
        },
        {
          // The primary major is over the threshold but has its earlier release, so it reads as
          // available and the trigger goes looking for a candidate inside the threshold.
          releaseMaturity: { version: '3.0.0', family: '3', earlierReleases: 1 },
          updateCandidates: {
            ...allCandidates,
            minor: { tag: '1.5.0', semverDiff: 'minor', firstSeenAt: aged, ...minor },
          },
        },
      );
    }

    test('offers a candidate whose own evidence shows the earlier releases the policy asks for', () => {
      const container = createCounting({ releaseMaturity: evidence(1) });
      expect(container.updateAvailable).toBe(true);
      const selected = selectCandidateWithinThreshold(container, 'minor');
      expect(selected.result?.tag).toBe('1.5.0');
      expect(selected.result?.releaseMaturity).toStrictEqual(evidence(1));
      expect(selected.updateAvailable).toBe(true);
    });

    test('holds a candidate whose own evidence shows too few earlier releases', () => {
      const container = createCounting({ releaseMaturity: evidence(0) });
      expect(selectCandidateWithinThreshold(container, 'minor-only')).toBe(container);
    });

    test('does not read the primary evidence as the candidate evidence', () => {
      const container = createCounting({ releaseMaturity: evidence(0) });
      expect(container.result?.releaseMaturity?.earlierReleases).toBe(1);
      expect(selectCandidateWithinThreshold(container, 'minor').result?.tag).not.toBe('1.5.0');
    });

    test('a candidate with no evidence does not satisfy the release count and is held', () => {
      const container = createCounting({});
      expect(container.updateAvailable).toBe(true);
      expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
    });

    test('a candidate with no evidence is offered once the age fallback has passed on its own age', () => {
      const container = createCounting({}, { maturityReleaseFallbackDays: 7 });
      const selected = selectCandidateWithinThreshold(container, 'minor');
      expect(selected.result?.tag).toBe('1.5.0');
      expect(selected.result).not.toHaveProperty('releaseMaturity');
      expect(selected.updateAvailable).toBe(true);
    });

    test('a candidate with no evidence stays held inside its own fallback window', () => {
      const container = createCounting(
        { firstSeenAt: new Date().toISOString() },
        { maturityReleaseFallbackDays: 7 },
      );
      expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
    });

    test('a candidate with no evidence still waits out the minimum age', () => {
      const fresh = createCounting({}, { maturityMinAgeDays: 30 });
      const young = createContainer(
        {
          updateDetectedAt: new Date().toISOString(),
          updatePolicy: fresh.updatePolicy,
        },
        {
          releaseMaturity: fresh.result?.releaseMaturity,
          updateCandidates: fresh.result?.updateCandidates,
        },
      );
      expect(selectCandidateWithinThreshold(young, 'minor')).toBe(young);
    });
  });

  describe('minimum age of a selected candidate', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

    // The primary major was first seen long ago, so it reads as available and the trigger goes
    // looking for a candidate inside the threshold.
    function createAging(minor: Record<string, unknown>, minAgeDays = 1) {
      return createContainer(
        {
          updateDetectedAt: daysAgo(400),
          firstSeenAt: daysAgo(400),
          updatePolicy: { maturityMode: 'mature', maturityMinAgeDays: minAgeDays },
        },
        {
          updateCandidates: {
            ...allCandidates,
            minor: { tag: '1.5.0', semverDiff: 'minor', ...minor },
          },
        },
      );
    }

    test('holds a freshly seen fallback candidate even when the primary is old', () => {
      const container = createAging({ firstSeenAt: new Date().toISOString() });
      expect(container.updateAvailable).toBe(true);
      expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
    });

    test('offers the fallback candidate once its own age exceeds the minimum', () => {
      const selected = selectCandidateWithinThreshold(
        createAging({ firstSeenAt: daysAgo(2) }),
        'minor',
      );
      expect(selected.result?.tag).toBe('1.5.0');
      expect(selected.updateAvailable).toBe(true);
    });

    test('applies the alternative tag type’s age when the primary is mature', () => {
      const container = createContainer(
        {
          updatePolicy: { maturityMode: 'mature' },
          updateDetectedAt: daysAgo(8),
          labels: {
            'dd.updatePolicy.maturityMinAgeDaysMinor': '10',
            'dd.updatePolicy.maturityMinAgeDaysPatch': '2',
          },
        },
        {
          updateCandidates: {
            ...allCandidates,
            minor: { ...allCandidates.minor, firstSeenAt: daysAgo(8) },
            patch: { ...allCandidates.patch, firstSeenAt: daysAgo(2) },
          },
        },
      );

      expect(container.updateAvailable).toBe(true);
      const selected = selectCandidateWithinThreshold(container, 'minor');
      expect(selected.result?.tag).toBe(allCandidates.patch.tag);
      expect(selected.updateAvailable).toBe(true);
    });

    test('ages the selected candidate from its own first sighting, not the primary', () => {
      const firstSeenAt = daysAgo(2);
      const container = createAging({ firstSeenAt });
      const selected = selectCandidateWithinThreshold(container, 'minor');
      expect(selected.firstSeenAt).toBe(firstSeenAt);
      expect(selected.updateDetectedAt).toBe(firstSeenAt);
      // The original keeps the primary's own clock.
      expect(container.firstSeenAt).not.toBe(firstSeenAt);
      expect(container.firstSeenAt).toBeDefined();
    });

    test('treats a legacy candidate with no first sighting as just seen and holds it', () => {
      const container = createAging({});
      expect(container.updateAvailable).toBe(true);
      expect(selectCandidateWithinThreshold(container, 'minor')).toBe(container);
    });

    test('does not let the primary clock leak into a candidate with no first sighting', () => {
      // No maturity policy, so the candidate is offered, and it must not read as seen when the
      // primary was.
      const container = createContainer(
        { updateDetectedAt: daysAgo(400), firstSeenAt: daysAgo(400) },
        { updateCandidates: allCandidates },
      );
      const selected = selectCandidateWithinThreshold(container, 'minor');
      expect(selected.result?.tag).toBe('1.5.0');
      expect(selected).not.toHaveProperty('firstSeenAt');
      expect(selected).not.toHaveProperty('updateDetectedAt');
    });
  });

  test('a selected candidate without a resolved digest is not fast-laned', () => {
    const container = createFastLaneContainer(PRIMARY);
    const selected = selectCandidateWithinThreshold(container, 'patch');
    expect(selected.result?.tag).toBe('1.2.9');
    expect(selected.securityFastLane).toBeUndefined();
  });
});
