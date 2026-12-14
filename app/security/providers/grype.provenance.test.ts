import { parseGrypeReport } from './grype.js';

const MAX = 1024 * 1024;

function report(descriptor: unknown, matches: unknown = []) {
  return JSON.stringify({ matches, descriptor });
}

describe('Grype report provenance', () => {
  test('reads the version, DB build time and checksum from the descriptor', () => {
    const parsed = parseGrypeReport(
      report({
        name: 'grype',
        version: '0.90.0',
        db: { built: '2026-12-01T01:02:03Z', schemaVersion: 6, checksum: 'sha256:abc' },
      }),
      MAX,
    );
    expect(parsed.provenance).toEqual({
      scanner: 'grype',
      version: '0.90.0',
      dbBuild: '2026-12-01T01:02:03Z#sha256:abc',
    });
  });

  test('reads a db status block and tolerates a missing checksum', () => {
    const parsed = parseGrypeReport(
      report({ version: '0.91.0', db: { status: { built: '2026-12-02T00:00:00Z' } } }),
      MAX,
    );
    expect(parsed.provenance).toEqual({
      scanner: 'grype',
      version: '0.91.0',
      dbBuild: '2026-12-02T00:00:00Z',
    });
  });

  test('is carried when the report has no matches array', () => {
    const parsed = parseGrypeReport(
      JSON.stringify({ descriptor: { version: '0.90.0', db: { built: 'b' } } }),
      MAX,
    );
    expect(parsed.provenance).toEqual({ scanner: 'grype', version: '0.90.0', dbBuild: 'b' });
  });

  test.each([
    ['no descriptor', undefined],
    ['descriptor is not an object', 'x'],
    ['no version', { db: { built: 'b' } }],
    ['no db', { version: '0.90.0' }],
    ['db is not an object', { version: '0.90.0', db: 'x' }],
    ['no built time', { version: '0.90.0', db: { checksum: 'c' } }],
    ['blank built time', { version: '0.90.0', db: { built: ' ' } }],
  ])('has no provenance when %s', (_label, descriptor) => {
    expect(parseGrypeReport(report(descriptor), MAX).provenance).toBeUndefined();
  });

  test('has no provenance when the report is not an object', () => {
    expect(parseGrypeReport('[]', MAX).provenance).toBeUndefined();
  });
});
