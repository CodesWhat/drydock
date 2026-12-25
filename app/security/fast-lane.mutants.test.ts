import type { Container } from '../model/container.js';
import {
  evaluateSecurityFastLane,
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
const NEW = `sha256:${'b'.repeat(64)}`;

type Scan = NonNullable<Container['security']>['scan'];

function scan(critical: string[], high: string[], overrides: Record<string, unknown> = {}): Scan {
  return {
    scanner: 'trivy',
    provenance: [PROVENANCE],
    image: `repo/app@${RUN}`,
    scannedRef: `repo/app@${RUN}`,
    imageDigest: RUN,
    scannedAt: '2026-01-01T00:00:00.000Z',
    status: 'blocked',
    blockSeverities: ['CRITICAL', 'HIGH'],
    blockingCount: critical.length + high.length,
    summary: { unknown: 0, low: 0, medium: 0, high: high.length, critical: critical.length },
    vulnerabilities: [],
    severityIds: { critical, high },
    ...overrides,
  } as never;
}

function candidate(critical: string[], high: string[]): Scan {
  return scan(critical, high, {
    image: `repo/app@${NEW}`,
    scannedRef: `repo/app@${NEW}`,
    imageDigest: NEW,
    scannedAt: '2026-01-02T00:00:00.000Z',
  });
}

function container(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'web',
    labels: { [SECURITY_FAST_LANE_LABEL]: 'true' },
    image: { digest: { value: RUN } },
    result: { tag: '2.0.0', digest: NEW },
    security: { scan: scan(['CVE-1'], []), updateScan: candidate([], []) },
    ...overrides,
  } as unknown as Container;
}

describe('fast lane evaluation of containers with missing parts', () => {
  test('a container without an image has no running evidence and does not throw', () => {
    const subject = container({ image: undefined });

    expect(() => evaluateSecurityFastLane(subject)).not.toThrow();
    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
    expect(needsFastLaneCandidateScan(subject)).toBe(false);
  });

  test('an image without a digest has no running evidence and does not throw', () => {
    const subject = container({ image: {} });

    expect(() => evaluateSecurityFastLane(subject)).not.toThrow();
    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
    expect(needsFastLaneCandidateScan(subject)).toBe(false);
  });

  test('a container without a pending result does not qualify and needs no candidate scan', () => {
    const subject = container({ result: undefined });

    expect(() => evaluateSecurityFastLane(subject)).not.toThrow();
    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
    expect(needsFastLaneCandidateScan(subject)).toBe(false);
  });

  test('a container without any security record does not qualify', () => {
    const subject = container({ security: undefined });

    expect(() => evaluateSecurityFastLane(subject)).not.toThrow();
    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
  });

  test('a container with a running scan but no candidate scan still needs one', () => {
    const subject = container({ security: { scan: scan(['CVE-1'], []) } });

    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
    expect(needsFastLaneCandidateScan(subject)).toBe(true);
  });
});

describe('fast lane fixed ids', () => {
  test('lists fixed criticals then fixed highs, each group sorted', () => {
    const subject = container({
      security: {
        scan: scan(['CVE-9', 'CVE-1', 'CVE-5'], ['GHSA-z', 'GHSA-a', 'GHSA-m']),
        updateScan: candidate([], []),
      },
    });

    expect(evaluateSecurityFastLane(subject)).toStrictEqual({
      fixedIds: ['CVE-1', 'CVE-5', 'CVE-9', 'GHSA-a', 'GHSA-m', 'GHSA-z'],
      fixedCount: 6,
      fixedCritical: 3,
      fixedHigh: 3,
    });
  });

  test('does not reorder the stored scan while sorting', () => {
    const running = scan(['CVE-9', 'CVE-1'], ['GHSA-z', 'GHSA-a']);
    const subject = container({ security: { scan: running, updateScan: candidate([], []) } });

    evaluateSecurityFastLane(subject);

    expect(running?.severityIds).toStrictEqual({
      critical: ['CVE-9', 'CVE-1'],
      high: ['GHSA-z', 'GHSA-a'],
    });
  });
});

describe('fast lane scanner match', () => {
  test("a candidate scanned by another scanner is not compared, even when both scanners' provenance is current", () => {
    const grype = { scanner: 'grype', version: '0.80.0', dbBuild: '2026-12-01#abc' } as const;
    recordScannerProvenance(grype);
    const subject = container({
      security: {
        scan: scan(['CVE-1'], []),
        updateScan: { ...candidate([], []), scanner: 'grype', provenance: [grype] },
      },
    });

    expect(evaluateSecurityFastLane(subject)).toBeUndefined();
    expect(needsFastLaneCandidateScan(subject)).toBe(true);
  });
});
