import {
  buildScanProvenance,
  getCurrentProvenance,
  invalidateTrivyProvenance,
  isScanProvenanceCurrent,
  parseTrivyVersionProvenance,
  provenanceEquals,
  recordScannerProvenance,
  resetScannerProvenance,
  resolveTrivyProvenance,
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

describe('resolveTrivyProvenance', () => {
  const payload = {
    Version: '0.58.0',
    VulnerabilityDB: { Version: 2, UpdatedAt: '2026-12-01' },
  };

  test('loads once and serves later scans from the cache', async () => {
    const load = vi.fn(async () => payload);
    const first = await resolveTrivyProvenance(load);
    const second = await resolveTrivyProvenance(load);
    expect(first).toEqual(trivy);
    expect(second).toEqual(trivy);
    expect(load).toHaveBeenCalledTimes(1);
    expect(getCurrentProvenance('trivy')).toEqual([trivy]);
  });

  test('shares one load between concurrent scans', async () => {
    const load = vi.fn(async () => payload);
    await Promise.all([resolveTrivyProvenance(load), resolveTrivyProvenance(load)]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('a load that was invalidated does not detach the one that replaced it', async () => {
    const releases: Array<(value: unknown) => void> = [];
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          releases.push(resolve);
        }),
    );
    const stale = resolveTrivyProvenance(load);
    invalidateTrivyProvenance();
    const current = resolveTrivyProvenance(load);
    releases[0](payload);
    await stale;
    const joined = resolveTrivyProvenance(load);

    expect(load).toHaveBeenCalledTimes(2);
    releases[1](payload);
    expect(await Promise.all([current, joined])).toEqual([trivy, trivy]);
  });

  test('reloads after the DB changed under a new hint', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(payload)
      .mockResolvedValueOnce({
        ...payload,
        VulnerabilityDB: { Version: 2, UpdatedAt: '2026-12-02' },
      });
    await resolveTrivyProvenance(load, 'db-1');
    await resolveTrivyProvenance(load, 'db-1');
    expect(load).toHaveBeenCalledTimes(1);
    const refreshed = await resolveTrivyProvenance(load, 'db-2');
    expect(load).toHaveBeenCalledTimes(2);
    expect(refreshed?.dbBuild).toBe('v2@2026-12-02');
    expect(getCurrentProvenance('trivy')?.[0].dbBuild).toBe('v2@2026-12-02');
  });

  test('a scan without a hint keeps the cached entry', async () => {
    const load = vi.fn(async () => payload);
    await resolveTrivyProvenance(load, 'db-1');
    await resolveTrivyProvenance(load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('reloads after invalidation', async () => {
    const load = vi.fn(async () => payload);
    await resolveTrivyProvenance(load);
    invalidateTrivyProvenance();
    await resolveTrivyProvenance(load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test('invalidation drops the current provenance so the fast lane fails closed', async () => {
    await resolveTrivyProvenance(async () => payload);
    invalidateTrivyProvenance();
    expect(getCurrentProvenance('trivy')).toBeUndefined();
  });

  test('does not cache a failed or unparsable load', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ nope: true })
      .mockResolvedValueOnce(payload);
    expect(await resolveTrivyProvenance(load)).toBeUndefined();
    expect(await resolveTrivyProvenance(load)).toBeUndefined();
    expect(await resolveTrivyProvenance(load)).toEqual(trivy);
    expect(load).toHaveBeenCalledTimes(3);
  });

  test('an invalidation during a load keeps the stale result out of the cache', async () => {
    let release: (value: unknown) => void = () => undefined;
    const slow = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const pending = resolveTrivyProvenance(slow);
    invalidateTrivyProvenance();
    release(payload);
    await pending;
    expect(getCurrentProvenance('trivy')).toBeUndefined();
    const load = vi.fn(async () => payload);
    await resolveTrivyProvenance(load);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
