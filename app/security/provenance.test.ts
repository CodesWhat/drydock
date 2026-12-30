import {
  buildScanProvenance,
  getCurrentProvenance,
  invalidateTrivyProvenance,
  isScanProvenanceCurrent,
  parseTrivyVersionProvenance,
  provenanceEquals,
  recordScannerProvenance,
  rememberTrivyProvenance,
  resetScannerProvenance,
  type ScannerProvenance,
} from './provenance.js';

const trivy: ScannerProvenance = { scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01' };
const grype: ScannerProvenance = { scanner: 'grype', version: '0.90.0', dbBuild: '2026-12-01#abc' };

beforeEach(() => {
  resetScannerProvenance();
});

describe('parseTrivyVersionProvenance', () => {
  test('reads the version and the DB UpdatedAt and Version', () => {
    expect(
      parseTrivyVersionProvenance({
        Version: '0.58.0',
        VulnerabilityDB: { Version: 2, UpdatedAt: '2026-12-01T00:00:00Z' },
      }),
    ).toEqual({ scanner: 'trivy', version: '0.58.0', dbBuild: 'v2@2026-12-01T00:00:00Z' });
  });

  test('uses UpdatedAt alone when the DB has no version', () => {
    expect(
      parseTrivyVersionProvenance({
        Version: '0.58.0',
        VulnerabilityDB: { UpdatedAt: '2026-12-01T00:00:00Z' },
      }),
    ).toEqual({ scanner: 'trivy', version: '0.58.0', dbBuild: '2026-12-01T00:00:00Z' });
  });

  test.each([
    ['not an object', 'text'],
    ['null', null],
    ['undefined', undefined],
    ['no version', { VulnerabilityDB: { UpdatedAt: 'x' } }],
    ['blank version', { Version: ' ', VulnerabilityDB: { UpdatedAt: 'x' } }],
    ['no DB', { Version: '0.58.0' }],
    ['no UpdatedAt', { Version: '0.58.0', VulnerabilityDB: {} }],
    ['blank UpdatedAt', { Version: '0.58.0', VulnerabilityDB: { UpdatedAt: '' } }],
  ])('is undefined for %s', (_label, payload) => {
    expect(parseTrivyVersionProvenance(payload)).toBeUndefined();
  });
});

describe('current provenance', () => {
  test('is undefined until every provider of the scanner has recorded one', () => {
    expect(getCurrentProvenance('trivy')).toBeUndefined();
    recordScannerProvenance(trivy);
    expect(getCurrentProvenance('trivy')).toEqual([trivy]);
    expect(getCurrentProvenance('grype')).toBeUndefined();
    expect(getCurrentProvenance('both')).toBeUndefined();
    recordScannerProvenance(grype);
    expect(getCurrentProvenance('grype')).toEqual([grype]);
    expect(getCurrentProvenance('both')).toEqual([grype, trivy]);
  });

  test('a later record replaces the earlier one', () => {
    recordScannerProvenance(trivy);
    recordScannerProvenance({ ...trivy, dbBuild: 'v2@2026-12-02' });
    expect(getCurrentProvenance('trivy')).toEqual([{ ...trivy, dbBuild: 'v2@2026-12-02' }]);
  });
});

describe('buildScanProvenance', () => {
  test('sorts by scanner and records the current provenance', () => {
    expect(buildScanProvenance([trivy, grype])).toEqual([grype, trivy]);
    expect(getCurrentProvenance('both')).toEqual([grype, trivy]);
  });

  test('is undefined and records nothing when a provider has none', () => {
    expect(buildScanProvenance([trivy, undefined])).toBeUndefined();
    expect(getCurrentProvenance('trivy')).toBeUndefined();
    expect(buildScanProvenance([])).toBeUndefined();
  });
});

describe('provenanceEquals', () => {
  test('requires every field of every entry to match', () => {
    expect(provenanceEquals([trivy], [{ ...trivy }])).toBe(true);
    expect(provenanceEquals([trivy], [{ ...trivy, version: '0.59.0' }])).toBe(false);
    expect(provenanceEquals([trivy], [{ ...trivy, dbBuild: 'other' }])).toBe(false);
    expect(provenanceEquals([trivy], [{ ...trivy, scanner: 'grype' }])).toBe(false);
    expect(provenanceEquals([trivy], [trivy, grype])).toBe(false);
  });

  test('fails closed when either side is missing or empty', () => {
    expect(provenanceEquals(undefined, [trivy])).toBe(false);
    expect(provenanceEquals([trivy], undefined)).toBe(false);
    expect(provenanceEquals(undefined, undefined)).toBe(false);
    expect(provenanceEquals([], [])).toBe(false);
  });
});

describe('isScanProvenanceCurrent', () => {
  test('is true only when the scan matches the current provenance', () => {
    recordScannerProvenance(trivy);
    expect(isScanProvenanceCurrent({ scanner: 'trivy', provenance: [trivy] })).toBe(true);
    expect(
      isScanProvenanceCurrent({ scanner: 'trivy', provenance: [{ ...trivy, version: '1' }] }),
    ).toBe(false);
    expect(isScanProvenanceCurrent({ scanner: 'trivy' })).toBe(false);
  });

  test('is false when there is no current provenance', () => {
    expect(isScanProvenanceCurrent({ scanner: 'trivy', provenance: [trivy] })).toBe(false);
  });
});

describe('rememberTrivyProvenance', () => {
  const payload = {
    Version: '0.58.0',
    VulnerabilityDB: { Version: 2, UpdatedAt: '2026-12-01' },
  };

  test('makes a version answer the current provenance', () => {
    expect(rememberTrivyProvenance(payload)).toEqual(trivy);
    expect(getCurrentProvenance('trivy')).toEqual([trivy]);
  });

  test('keeps the current provenance when an answer cannot be parsed', () => {
    rememberTrivyProvenance(payload);

    expect(rememberTrivyProvenance({ nope: true })).toBeUndefined();
    expect(getCurrentProvenance('trivy')).toEqual([trivy]);
  });

  test('invalidation drops the current provenance so the fast lane fails closed', () => {
    rememberTrivyProvenance(payload);
    invalidateTrivyProvenance();

    expect(getCurrentProvenance('trivy')).toBeUndefined();
  });
});
