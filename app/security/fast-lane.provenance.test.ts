import type { Container } from '../model/container.js';
import {
  evaluateSecurityFastLane,
  isComparableCandidateScan,
  needsFastLaneCandidateScan,
  SECURITY_FAST_LANE_LABEL,
} from './fast-lane.js';
import {
  recordScannerProvenance,
  resetScannerProvenance,
  type ScannerProvenance,
} from './provenance.js';

const RUN = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;

type Scan = NonNullable<Container['security']>['scan'];

const CURRENT: ScannerProvenance = {
  scanner: 'trivy',
  version: '0.58.0',
  dbBuild: 'v2@2026-12-01',
};

function scan(overrides: Record<string, unknown> = {}): Scan {
  return {
    scanner: 'trivy',
    provenance: [CURRENT],
    image: `repo/app@${RUN}`,
    scannedRef: `repo/app@${RUN}`,
    imageDigest: RUN,
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'blocked',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: 1,
    summary: { unknown: 0, low: 0, medium: 0, high: 0, critical: 1 },
    vulnerabilities: [],
    severityIds: { critical: ['CVE-1'], high: [] },
    ...overrides,
  } as never;
}

function candidate(overrides: Record<string, unknown> = {}): Scan {
  return scan({
    image: `repo/app@${NEW}`,
    scannedRef: `repo/app@${NEW}`,
    imageDigest: NEW,
    scannedAt: '2026-01-02T00:00:00.000Z',
    status: 'passed',
    blockingCount: 0,
    severityIds: { critical: [], high: [] },
    ...overrides,
  });
}

function container(running: Scan, updateScan: Scan | undefined): Container {
  return {
    id: 'c1',
    name: 'web',
    labels: { [SECURITY_FAST_LANE_LABEL]: 'true' },
    image: { digest: { value: RUN } },
    result: { tag: '2.0.0', digest: NEW },
    security: { scan: running, ...(updateScan ? { updateScan } : {}) },
  } as unknown as Container;
}

beforeEach(() => {
  resetScannerProvenance();
  recordScannerProvenance(CURRENT);
});

describe('fast lane requires equal scanner provenance', () => {
  test('equal provenance allows the fast lane', () => {
    expect(evaluateSecurityFastLane(container(scan(), candidate()))).toMatchObject({
      fixedIds: ['CVE-1'],
    });
    expect(isComparableCandidateScan(candidate()!, scan()!, NEW)).toBe(true);
  });

  test('a different scanner version on the candidate denies', () => {
    const other = candidate({ provenance: [{ ...CURRENT, version: '0.57.0' }] });
    expect(evaluateSecurityFastLane(container(scan(), other))).toBeUndefined();
    expect(isComparableCandidateScan(other!, scan()!, NEW)).toBe(false);
  });

  test('a different DB build on the candidate denies', () => {
    const other = candidate({ provenance: [{ ...CURRENT, dbBuild: 'v2@2026-11-30' }] });
    expect(evaluateSecurityFastLane(container(scan(), other))).toBeUndefined();
    expect(isComparableCandidateScan(other!, scan()!, NEW)).toBe(false);
  });

  test('a different scanner in the provenance denies', () => {
    const other = candidate({ provenance: [{ ...CURRENT, scanner: 'grype' }] });
    expect(isComparableCandidateScan(other!, scan()!, NEW)).toBe(false);
  });

  test('a running scan from another DB build denies', () => {
    const old = scan({ provenance: [{ ...CURRENT, dbBuild: 'v2@2026-11-30' }] });
    expect(evaluateSecurityFastLane(container(old, candidate()))).toBeUndefined();
    expect(isComparableCandidateScan(candidate()!, old!, NEW)).toBe(false);
  });

  test('a candidate scan without provenance denies', () => {
    const none = candidate({ provenance: undefined });
    expect(evaluateSecurityFastLane(container(scan(), none))).toBeUndefined();
    expect(isComparableCandidateScan(none!, scan()!, NEW)).toBe(false);
  });

  test('a running scan without provenance denies', () => {
    const none = scan({ provenance: undefined });
    expect(evaluateSecurityFastLane(container(none, candidate()))).toBeUndefined();
    expect(isComparableCandidateScan(candidate()!, none!, NEW)).toBe(false);
  });

  test('missing current provenance denies even when both scans agree', () => {
    resetScannerProvenance();
    expect(evaluateSecurityFastLane(container(scan(), candidate()))).toBeUndefined();
    expect(isComparableCandidateScan(candidate()!, scan()!, NEW)).toBe(false);
  });

  test('a scanner "both" scan needs both providers current', () => {
    const grype: ScannerProvenance = { scanner: 'grype', version: '0.90.0', dbBuild: 'b#c' };
    const both = (overrides = {}) =>
      scan({ scanner: 'both', provenance: [grype, CURRENT], ...overrides });
    const bothCandidate = candidate({ scanner: 'both', provenance: [grype, CURRENT] });
    expect(isComparableCandidateScan(bothCandidate!, both()!, NEW)).toBe(false);
    recordScannerProvenance(grype);
    expect(isComparableCandidateScan(bothCandidate!, both()!, NEW)).toBe(true);
    recordScannerProvenance({ ...grype, version: '0.91.0' });
    expect(isComparableCandidateScan(bothCandidate!, both()!, NEW)).toBe(false);
  });
});

describe('needsFastLaneCandidateScan with provenance', () => {
  test('wants a scan when the stored candidate has other provenance', () => {
    const other = candidate({ provenance: [{ ...CURRENT, version: '0.57.0' }] });
    expect(needsFastLaneCandidateScan(container(scan(), other))).toBe(true);
  });

  test('does not want a scan when the running scan is not current', () => {
    const old = scan({ provenance: [{ ...CURRENT, dbBuild: 'v2@2026-11-30' }] });
    expect(needsFastLaneCandidateScan(container(old, undefined))).toBe(false);
    expect(needsFastLaneCandidateScan(container(scan({ provenance: undefined }), undefined))).toBe(
      false,
    );
  });

  test('is false for a comparable candidate', () => {
    expect(needsFastLaneCandidateScan(container(scan(), candidate()))).toBe(false);
  });
});
