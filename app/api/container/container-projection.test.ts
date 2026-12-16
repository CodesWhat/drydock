import { afterEach, describe, expect, test } from 'vitest';
import { setKevCatalog } from '../../security/kev-catalog.js';
import {
  createProjectionView,
  projectScanWithKev,
  stripContainerDetailOnlySecurityFields,
} from './container-projection.js';

function createScan(image: string, vulnerabilityCount = 2) {
  return {
    scanner: 'trivy',
    image,
    scannedAt: '2026-08-29T00:00:00.000Z',
    status: 'unsafe',
    blockSeverities: ['critical'],
    blockingCount: 1,
    summary: { unknown: 0, low: 1, medium: 0, high: 0, critical: 1 },
    vulnerabilities: Array.from({ length: vulnerabilityCount }, (_unused, index) => ({
      id: `CVE-2026-${index}`,
      severity: 'CRITICAL',
    })),
  };
}

describe('createProjectionView', () => {
  test('reads overridden values and passes everything else through', () => {
    const view = createProjectionView({ kept: 'a', replaced: 'b' }, [['replaced', 'c']]);

    expect(view.replaced).toBe('c');
    expect(view.kept).toBe('a');
  });

  test('reports an overridden key that the target does not have', () => {
    const view = createProjectionView({ kept: 'a' } as Record<string, unknown>, [['added', 1]]);

    expect('added' in view).toBe(true);
    expect('kept' in view).toBe(true);
    expect('missing' in view).toBe(false);
    expect(Object.keys(view).sort()).toEqual(['added', 'kept']);
    expect(view.added).toBe(1);
  });

  test('serialises and spreads with the overridden values', () => {
    const view = createProjectionView({ a: 1, b: 2 }, [['b', 9]]);

    expect(JSON.parse(JSON.stringify(view))).toEqual({ a: 1, b: 9 });
    expect({ ...view }).toEqual({ a: 1, b: 9 });
  });

  test('an undefined override is an own key that JSON drops', () => {
    const view = createProjectionView({ a: 1, b: 2 }, [['b', undefined]]);

    expect(Object.keys(view).sort()).toEqual(['a', 'b']);
    expect(JSON.parse(JSON.stringify(view))).toEqual({ a: 1 });
  });

  test('keeps a non-configurable non-writable property reportable when the value is unchanged', () => {
    const target = {};
    Object.defineProperty(target, 'frozen', {
      value: 'same',
      writable: false,
      configurable: false,
      enumerable: true,
    });
    const view = createProjectionView(target, [['frozen', 'same']]);

    expect(Object.getOwnPropertyDescriptor(view, 'frozen')).toEqual({
      value: 'same',
      writable: false,
      configurable: false,
      enumerable: true,
    });
  });

  test('reports a writable override as writable', () => {
    const view = createProjectionView({ a: 1 }, [['a', 2]]);

    expect(Object.getOwnPropertyDescriptor(view, 'a')).toEqual({
      value: 2,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  });

  test('reports an accessor-backed override as writable', () => {
    const target = {};
    Object.defineProperty(target, 'computed', {
      get: () => 'original',
      configurable: true,
      enumerable: true,
    });
    const view = createProjectionView(target, [['computed', 'override']]);

    expect(Object.getOwnPropertyDescriptor(view, 'computed')).toEqual({
      value: 'override',
      writable: true,
      configurable: true,
      enumerable: true,
    });
  });
});

describe('stripContainerDetailOnlySecurityFields', () => {
  test('returns the container untouched when it carries no security block', () => {
    const container = { id: 'c1', name: 'nginx' };

    expect(stripContainerDetailOnlySecurityFields(container)).toBe(container);
  });

  test('carries the rendered link label links into the list payload', () => {
    const links = { doc: 'https://docs.test', changelog: 'https://changes.test' };
    const container = {
      id: 'c1',
      links,
      security: { scan: createScan('acme/web:1.0.0') },
    } as never;

    const projected = JSON.parse(JSON.stringify(stripContainerDetailOnlySecurityFields(container)));

    expect(projected.links).toEqual(links);
  });

  test('empties both vulnerability arrays and drops the detail-only documents', () => {
    const container = {
      id: 'c1',
      security: {
        scan: createScan('acme/web:1.0.0'),
        updateScan: createScan('acme/web:1.1.0'),
        sbom: { generator: 'trivy', components: ['a', 'b'] },
        updateSbom: { generator: 'trivy', components: ['a', 'b'] },
        signature: { verifier: 'cosign', status: 'verified' },
        updateSignature: { verifier: 'cosign', status: 'verified' },
      },
    } as never;

    const projected = JSON.parse(JSON.stringify(stripContainerDetailOnlySecurityFields(container)));

    expect(projected.security.scan.vulnerabilities).toEqual([]);
    expect(projected.security.updateScan.vulnerabilities).toEqual([]);
    expect(projected.security.scan.blockingCount).toBe(1);
    expect(projected.security.scan.summary).toEqual({
      unknown: 0,
      low: 1,
      medium: 0,
      high: 0,
      critical: 1,
    });
    expect(projected.security.sbom).toBeUndefined();
    expect(projected.security.updateSbom).toBeUndefined();
    expect(projected.security.signature).toBeUndefined();
    expect(projected.security.updateSignature).toBeUndefined();
  });

  test('leaves the source container object unmodified', () => {
    const scan = createScan('acme/web:1.0.0');
    const container = { id: 'c1', security: { scan } } as never;

    stripContainerDetailOnlySecurityFields(container);

    expect(scan.vulnerabilities).toHaveLength(2);
  });

  test('keeps a security block that has neither scan nor updateScan', () => {
    const container = {
      id: 'c1',
      security: { sbom: { generator: 'trivy' } },
    } as never;

    const projected = stripContainerDetailOnlySecurityFields(container) as {
      security: { scan?: unknown; updateScan?: unknown; sbom?: unknown };
    };

    expect(projected.security.scan).toBeUndefined();
    expect(projected.security.updateScan).toBeUndefined();
    expect(projected.security.sbom).toBeUndefined();
  });

  test('keeps the vulnerability arrays when asked not to strip them', () => {
    const container = {
      id: 'c1',
      security: {
        scan: createScan('acme/web:1.0.0'),
        updateScan: createScan('acme/web:1.1.0'),
        sbom: { generator: 'trivy' },
      },
    } as never;

    const projected = stripContainerDetailOnlySecurityFields(container, false) as {
      security: {
        scan: { vulnerabilities: unknown[] };
        updateScan: { vulnerabilities: unknown[] };
        sbom?: unknown;
      };
    };

    expect(projected.security.scan.vulnerabilities).toHaveLength(2);
    expect(projected.security.updateScan.vulnerabilities).toHaveLength(2);
    expect(projected.security.sbom).toBeUndefined();
  });
});

describe('CISA KEV flags on a projected scan', () => {
  afterEach(() => {
    setKevCatalog(undefined);
  });

  const container = () =>
    ({
      id: 'c1',
      security: {
        scan: createScan('acme/web:1.0.0', 3),
        updateScan: createScan('acme/web:1.1.0', 1),
      },
    }) as never;

  test('adds nothing while the catalog is not loaded', () => {
    const scan = JSON.parse(JSON.stringify(stripContainerDetailOnlySecurityFields(container())))
      .security.scan;

    expect(scan).not.toHaveProperty('kevCount');
    expect(scan.vulnerabilities).toEqual([]);
    expect(
      projectScanWithKev(createScan('acme/web:1.0.0')).vulnerabilities.every(
        (vuln) => !('kev' in vuln),
      ),
    ).toBe(true);
  });

  test('the list view gets kevCount on both scans, counted before the findings are stripped', () => {
    setKevCatalog(['CVE-2026-0', 'CVE-2026-2']);

    const { security } = JSON.parse(
      JSON.stringify(stripContainerDetailOnlySecurityFields(container())),
    );

    expect(security.scan.kevCount).toBe(2);
    expect(security.scan.vulnerabilities).toEqual([]);
    expect(security.updateScan.kevCount).toBe(1);
  });

  test('with the findings kept, the ones in the catalog carry kev: true', () => {
    setKevCatalog(['CVE-2026-1']);

    const { security } = JSON.parse(
      JSON.stringify(stripContainerDetailOnlySecurityFields(container(), false)),
    );

    expect(security.scan.kevCount).toBe(1);
    expect(security.scan.vulnerabilities.map((vuln: { kev?: boolean }) => vuln.kev)).toEqual([
      undefined,
      true,
      undefined,
    ]);
  });

  test('does not change the stored scan', () => {
    setKevCatalog(['CVE-2026-1']);
    const source = createScan('acme/web:1.0.0', 3);

    JSON.stringify(projectScanWithKev(source));

    expect(source).not.toHaveProperty('kevCount');
    expect(source.vulnerabilities[1]).not.toHaveProperty('kev');
  });

  test('a refreshed catalog changes the same container without a rescan', () => {
    const source = container();
    setKevCatalog(['CVE-2026-0']);
    const first = JSON.parse(JSON.stringify(stripContainerDetailOnlySecurityFields(source)));

    setKevCatalog(['CVE-2026-0', 'CVE-2026-1', 'CVE-2026-2']);
    const second = JSON.parse(JSON.stringify(stripContainerDetailOnlySecurityFields(source)));

    expect(first.security.scan.kevCount).toBe(1);
    expect(second.security.scan.kevCount).toBe(3);
  });

  test('projectScanWithKev flags the findings of one scan', () => {
    setKevCatalog(['CVE-2026-1']);

    const scan = JSON.parse(JSON.stringify(projectScanWithKev(createScan('acme/web:1.0.0', 2))));

    expect(scan.kevCount).toBe(1);
    expect(scan.vulnerabilities).toEqual([
      { id: 'CVE-2026-0', severity: 'CRITICAL' },
      { id: 'CVE-2026-1', severity: 'CRITICAL', kev: true },
    ]);
  });
});
