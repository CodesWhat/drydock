import { describe, expect, test } from 'vitest';
import type { Container } from '../../model/container.js';
import { buildSecurityVulnerabilityOverviewResponse } from './security-overview.js';

const SCANNED_AT = '2026-02-01T10:00:00.000Z';

function createContainer(overrides: Record<string, unknown> = {}): Container {
  return {
    id: 'c1',
    name: 'nginx',
    displayName: 'nginx',
    image: { name: 'library/nginx', tag: { value: '1.0.0' } },
    security: { scan: { scannedAt: SCANNED_AT, vulnerabilities: [] } },
    ...overrides,
  } as unknown as Container;
}

function overview(
  containers: Container[],
  query: Record<string, string> = {},
  totalContainerCount?: number,
) {
  return buildSecurityVulnerabilityOverviewResponse(
    containers,
    query as never,
    totalContainerCount,
  );
}

const withFindings = (vulnerabilities: unknown[]) =>
  createContainer({ security: { scan: { scannedAt: SCANNED_AT, vulnerabilities } } });

describe('api/container/security-overview summaries', () => {
  test('shows whole non-negative update counts and zero for anything else', () => {
    const summary = { unknown: -3, low: 2.9, medium: Number.NaN, high: '4', critical: Infinity };
    const container = createContainer({
      security: { scan: { scannedAt: SCANNED_AT }, updateScan: { summary } },
    });

    expect(overview([container]).images[0].updateSummary).toEqual({
      unknown: 0,
      low: 2,
      medium: 0,
      high: 0,
      critical: 0,
    });
  });

  const latestOf = (...times: string[]) =>
    overview(
      times.map((scannedAt, index) =>
        createContainer({ id: `c${index}`, security: { scan: { scannedAt } } }),
      ),
    ).latestScannedAt;

  test('has no latest scan time when the only one is empty', () => {
    expect(latestOf('')).toBeNull();
  });

  test.each([
    [
      'compares scan times as instants, not as text',
      ['2026-01-01T10:00:00+05:00', '2026-01-01T09:00:00Z'],
      '2026-01-01T09:00:00Z',
    ],
    [
      'keeps the first of two spellings of the same instant',
      ['2026-01-01T10:00:00Z', '2026-01-01T10:00:00.000+00:00'],
      '2026-01-01T10:00:00Z',
    ],
    ['replaces an unreadable time with a real one', ['(unknown)', SCANNED_AT], SCANNED_AT],
    ['keeps a real time over an unreadable one', [SCANNED_AT, '(unknown)'], SCANNED_AT],
  ])('%s', (_case, times, expected) => {
    expect(latestOf(...times)).toBe(expected);
  });

  test.each([Number.NaN, Infinity])(
    'counts the given containers when the total count is %s',
    (totalContainerCount) => {
      expect(overview([createContainer()], {}, totalContainerCount).totalContainers).toBe(1);
    },
  );
});

describe('api/container/security-overview findings', () => {
  test('lists a null finding with placeholder values', () => {
    expect(overview([withFindings([null])]).images[0].vulnerabilities).toEqual([
      {
        id: 'unknown',
        severity: 'UNKNOWN',
        package: 'unknown',
        version: '',
        fixedIn: null,
        title: '',
        target: '',
        primaryUrl: '',
        publishedDate: '',
      },
    ]);
  });

  test('reads the alternate field names', () => {
    const finding = {
      fixedIn: '2.0.0',
      Title: 'Overflow',
      Target: 'usr/lib/libssl',
      PrimaryURL: 'https://example.test/cve',
    };

    expect(overview([withFindings([finding])]).images[0].vulnerabilities[0]).toEqual(
      expect.objectContaining({
        fixedIn: '2.0.0',
        title: 'Overflow',
        target: 'usr/lib/libssl',
        primaryUrl: 'https://example.test/cve',
      }),
    );
  });

  test('returns only the first page when a limit is given without an offset', () => {
    const response = overview([withFindings([{ id: 'CVE-1' }, { id: 'CVE-2' }])], { limit: '1' });

    expect(response.images[0].vulnerabilities.map(({ id }) => id)).toEqual(['CVE-1']);
    expect(response.hasMore).toBe(true);
  });

  test('gives a paged group no kevCount before the KEV catalog loads', () => {
    const response = overview([withFindings([{ id: 'CVE-1' }])], { limit: '1' });

    expect(response.images[0]).not.toHaveProperty('kevCount');
  });
});

describe('api/container/security-overview container identity', () => {
  test.each([
    ['a padded display name', { displayName: '  Web  ' }, 'Web'],
    ['a padded name', { displayName: undefined, name: '  web-1  ' }, 'web-1'],
    ['neither name', { displayName: undefined, name: undefined }, 'unknown'],
  ])('labels a container with %s', (_case, names, expected) => {
    expect(overview([createContainer(names)]).images[0].containerName).toBe(expected);
  });

  test('trims the image name and tag', () => {
    const container = createContainer({
      image: { name: ' library/nginx ', tag: { value: ' 1.0.0 ' } },
    });

    expect(overview([container]).images[0].imageName).toBe('library/nginx:1.0.0');
  });

  test.each([
    ['no id', [undefined], []],
    ['an empty id', [''], []],
    ['a repeated id', ['c1', 'c1'], ['c1']],
  ])('lists container ids correctly for %s', (_case, ids, expected) => {
    const response = overview(ids.map((id) => createContainer({ id })));

    expect(response.images[0].containerIds).toEqual(expected);
  });

  test('reports the kept last failure when the error record is no newer', () => {
    const container = createContainer({
      security: {
        scan: {
          status: 'error',
          error: 'from the error record',
          scannedAt: SCANNED_AT,
          lastFailure: { error: 'from the last failure', failedAt: SCANNED_AT },
        },
      },
    });

    expect(overview([container]).scanFailures[0].error).toBe('from the last failure');
  });
});
