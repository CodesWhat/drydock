import type { Container } from '../model/container.js';
import { validate } from '../model/container.js';
import {
  evaluateSecurityFastLane,
  getFastLaneCandidateDigests,
  needsFastLaneCandidateScan,
  SECURITY_FAST_LANE_LABEL,
} from './fast-lane.js';
import { recordScannerProvenance, resetScannerProvenance } from './provenance.js';

const PROVENANCE = { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01' } as const;

beforeEach(() => {
  resetScannerProvenance();
  recordScannerProvenance(PROVENANCE);
});

const RUN = `sha256:${'a'.repeat(64)}`;
const PLATFORM = `sha256:${'b'.repeat(64)}`;
const INDEX = `sha256:${'e'.repeat(64)}`;
const OTHER = `sha256:${'d'.repeat(64)}`;

type Scan = NonNullable<NonNullable<Container['security']>['scan']>;

function scan(overrides: Record<string, unknown> = {}): Scan {
  return {
    scanner: 'trivy',
    provenance: [PROVENANCE],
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
    ...overrides,
  } as never;
}

function candidateScan(overrides: Record<string, unknown> = {}): Scan {
  return scan({
    image: `repo/app@${PLATFORM}`,
    scannedRef: `repo/app@${PLATFORM}`,
    imageDigest: PLATFORM,
    scannedAt: '2026-01-02T00:00:00.000Z',
    severityIds: { critical: [], high: [] },
    status: 'passed',
    ...overrides,
  });
}

type Kind = 'tag' | 'digest';

/**
 * The same pending candidate, once as a newer tag and once as a newer digest of the running
 * tag. Only the way the update is described differs; the digests and scans are identical.
 */
function makeContainer(
  kind: Kind,
  options: { result?: Record<string, unknown>; updateScan?: Scan | undefined; running?: Scan } = {},
): Container {
  const result =
    kind === 'tag'
      ? { tag: '1.2.4', digest: PLATFORM, indexDigest: INDEX }
      : { tag: '1.2.3', digest: PLATFORM, indexDigest: INDEX };
  return {
    id: 'c1',
    name: 'web',
    labels: { [SECURITY_FAST_LANE_LABEL]: 'true' },
    image: { tag: { value: '1.2.3' }, digest: { value: RUN } },
    result: { ...result, ...options.result },
    updateKind:
      kind === 'tag'
        ? { kind: 'tag', localValue: '1.2.3', remoteValue: '1.2.4', semverDiff: 'patch' }
        : { kind: 'digest', localValue: RUN, remoteValue: PLATFORM },
    security: {
      scan: options.running ?? scan(),
      ...('updateScan' in options
        ? options.updateScan
          ? { updateScan: options.updateScan }
          : {}
        : { updateScan: candidateScan() }),
    },
  } as unknown as Container;
}

const KINDS: Kind[] = ['tag', 'digest'];

describe('fast lane evaluation of tag candidates', () => {
  test('a tag candidate with both digests is fast-laned under the same conditions as a digest candidate', () => {
    for (const kind of KINDS) {
      expect(evaluateSecurityFastLane(makeContainer(kind))).toStrictEqual({
        fixedIds: ['CVE-1'],
        fixedCount: 1,
        fixedCritical: 1,
        fixedHigh: 0,
      });
    }
  });

  test('a tag candidate on a single-arch image (no index digest) is fast-laned like a digest candidate', () => {
    for (const kind of KINDS) {
      const container = makeContainer(kind, { result: { indexDigest: undefined } });
      expect(evaluateSecurityFastLane(container)?.fixedCount).toBe(1);
    }
  });

  describe('fails closed', () => {
    test('without a platform digest', () => {
      for (const kind of KINDS) {
        const container = makeContainer(kind, { result: { digest: undefined } });
        expect(evaluateSecurityFastLane(container)).toBeUndefined();
        expect(needsFastLaneCandidateScan(container)).toBe(false);
      }
    });

    test('with a platform digest that is not a real content digest', () => {
      for (const kind of KINDS) {
        const container = makeContainer(kind, { result: { digest: '1.2.4' } });
        expect(evaluateSecurityFastLane(container)).toBeUndefined();
        expect(needsFastLaneCandidateScan(container)).toBe(false);
      }
    });

    test('with an index digest that is not a real content digest', () => {
      for (const indexDigest of ['latest', '', `sha256:${'E'.repeat(64)}`, 'sha256:abc']) {
        for (const kind of KINDS) {
          const container = makeContainer(kind, { result: { indexDigest } });
          expect(evaluateSecurityFastLane(container)).toBeUndefined();
          expect(needsFastLaneCandidateScan(container)).toBe(false);
        }
      }
    });

    test('when the candidate scan is of another platform digest', () => {
      for (const kind of KINDS) {
        const other = candidateScan({
          imageDigest: OTHER,
          image: `repo/app@${OTHER}`,
          scannedRef: `repo/app@${OTHER}`,
        });
        expect(
          evaluateSecurityFastLane(makeContainer(kind, { updateScan: other })),
        ).toBeUndefined();
      }
    });

    test('when the candidate scan is of the index digest instead of the platform digest', () => {
      for (const kind of KINDS) {
        const indexScan = candidateScan({
          imageDigest: INDEX,
          image: `repo/app@${INDEX}`,
          scannedRef: `repo/app@${INDEX}`,
        });
        expect(
          evaluateSecurityFastLane(makeContainer(kind, { updateScan: indexScan })),
        ).toBeUndefined();
      }
    });

    test('when the candidate scan was taken of a tag reference', () => {
      for (const kind of KINDS) {
        const tagScan = candidateScan({ scannedRef: 'repo/app:1.2.4' });
        expect(
          evaluateSecurityFastLane(makeContainer(kind, { updateScan: tagScan })),
        ).toBeUndefined();
      }
    });

    test('when the candidate scan is unusable', () => {
      const unusable: Array<Record<string, unknown>> = [
        { error: 'Trivy: db missing' },
        { status: 'error' },
        { severityIds: undefined },
        { scanner: 'grype' },
        { scannedAt: '2025-12-31T00:00:00.000Z' },
      ];
      for (const overrides of unusable) {
        for (const kind of KINDS) {
          const container = makeContainer(kind, { updateScan: candidateScan(overrides) });
          expect(evaluateSecurityFastLane(container)).toBeUndefined();
          expect(needsFastLaneCandidateScan(container)).toBe(true);
        }
      }
    });

    test('without a candidate scan', () => {
      for (const kind of KINDS) {
        const container = makeContainer(kind, { updateScan: undefined });
        expect(evaluateSecurityFastLane(container)).toBeUndefined();
        expect(needsFastLaneCandidateScan(container)).toBe(true);
      }
    });
  });

  test('the same guard inputs give the same verdict for both candidate kinds', () => {
    const inputs: Array<{ result?: Record<string, unknown>; updateScan?: Scan | undefined }> = [
      {},
      { result: { indexDigest: undefined } },
      { result: { digest: undefined } },
      { result: { indexDigest: 'latest' } },
      { updateScan: undefined },
      { updateScan: candidateScan({ imageDigest: OTHER }) },
      { updateScan: candidateScan({ error: 'boom' }) },
      { updateScan: candidateScan({ scannedAt: '2025-12-31T00:00:00.000Z' }) },
      { updateScan: candidateScan({ severityIds: { critical: ['CVE-1'], high: [] } }) },
      { updateScan: candidateScan({ severityIds: { critical: ['CVE-NEW'], high: [] } }) },
    ];
    for (const input of inputs) {
      const tag = makeContainer('tag', input);
      const digest = makeContainer('digest', input);
      expect(evaluateSecurityFastLane(tag)).toStrictEqual(evaluateSecurityFastLane(digest));
      expect(needsFastLaneCandidateScan(tag)).toBe(needsFastLaneCandidateScan(digest));
    }
  });
});

describe('getFastLaneCandidateDigests', () => {
  test('returns the platform digest and the index digest when both are real digests', () => {
    expect(getFastLaneCandidateDigests({ digest: PLATFORM, indexDigest: INDEX })).toStrictEqual({
      digest: PLATFORM,
      indexDigest: INDEX,
    });
  });

  test('returns just the platform digest when the lookup resolved no manifest list', () => {
    expect(getFastLaneCandidateDigests({ tag: '1.2.4', digest: PLATFORM })).toStrictEqual({
      digest: PLATFORM,
    });
  });

  test('returns nothing for a missing result, a missing platform digest or a malformed digest', () => {
    expect(getFastLaneCandidateDigests(undefined)).toBeUndefined();
    expect(getFastLaneCandidateDigests({ tag: '1.2.4' })).toBeUndefined();
    expect(getFastLaneCandidateDigests({ tag: '1.2.4', indexDigest: INDEX })).toBeUndefined();
    expect(getFastLaneCandidateDigests({ digest: '1.2.4' })).toBeUndefined();
    expect(getFastLaneCandidateDigests({ digest: PLATFORM, indexDigest: 'x' })).toBeUndefined();
  });
});

describe('stored candidates from before the digests were recorded', () => {
  function storedContainer(result: Record<string, unknown>) {
    return validate({
      id: 'container-123456789',
      name: 'test',
      watcher: 'test',
      labels: { [SECURITY_FAST_LANE_LABEL]: 'true' },
      image: {
        id: 'image-123456789',
        registry: { name: 'hub', url: 'https://hub' },
        name: 'organization/image',
        tag: { value: '1.2.3', semver: true },
        digest: { watch: false, value: RUN },
        architecture: 'arch',
        os: 'os',
      },
      result,
      security: { scan: scan(), updateScan: candidateScan() },
    } as never);
  }

  test('load without the new fields and are not fast-laned', () => {
    const container = storedContainer({
      tag: '1.2.4',
      updateCandidates: {
        patch: { tag: '1.2.4', semverDiff: 'patch' },
        minor: { tag: '1.3.0', semverDiff: 'minor' },
      },
    });
    expect(container.result?.digest).toBeUndefined();
    expect(container.result?.indexDigest).toBeUndefined();
    expect(container.result?.updateCandidates?.patch).toStrictEqual({
      tag: '1.2.4',
      semverDiff: 'patch',
    });
    expect(container.securityFastLane).toBeUndefined();
  });

  test('load with the new fields and are fast-laned', () => {
    const container = storedContainer({
      tag: '1.2.4',
      digest: PLATFORM,
      indexDigest: INDEX,
      updateCandidates: {
        patch: { tag: '1.2.4', digest: PLATFORM, indexDigest: INDEX, semverDiff: 'patch' },
        minor: { tag: '1.3.0', semverDiff: 'minor' },
      },
    });
    expect(container.result?.updateCandidates?.patch?.indexDigest).toBe(INDEX);
    expect(container.securityFastLane?.fixedCount).toBe(1);
  });

  test('a stored candidate with a malformed index digest is not fast-laned', () => {
    const container = storedContainer({ tag: '1.2.4', digest: PLATFORM, indexDigest: 'latest' });
    expect(container.securityFastLane).toBeUndefined();
  });
});
