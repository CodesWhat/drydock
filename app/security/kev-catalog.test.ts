import {
  annotateKevFindings,
  countKevFindings,
  isKevCatalogActive,
  isKevListed,
  KEV_MAX_FEED_BYTES,
  parseKevFeed,
  setKevCatalog,
} from './kev-catalog.js';

afterEach(() => {
  setKevCatalog(undefined);
});

const feed = (vulnerabilities: unknown) => JSON.stringify({ vulnerabilities });

describe('parseKevFeed', () => {
  test('reads the cveID of every entry', () => {
    const ids = parseKevFeed(
      feed([
        {
          cveID: 'CVE-2021-44228',
          dateAdded: '2021-12-10',
          dueDate: '2021-12-24',
          knownRansomwareCampaignUse: 'Known',
        },
        { cveID: 'CVE-2024-1234567' },
      ]),
    );

    expect(ids.sort()).toEqual(['CVE-2021-44228', 'CVE-2024-1234567']);
  });

  test('deduplicates repeated ids and trims whitespace', () => {
    expect(
      parseKevFeed(feed([{ cveID: ' CVE-2021-44228 ' }, { cveID: 'CVE-2021-44228' }])),
    ).toEqual(['CVE-2021-44228']);
  });

  test('trims an id that only appears padded', () => {
    expect(parseKevFeed(feed([{ cveID: ' CVE-2021-44228\n' }]))).toEqual(['CVE-2021-44228']);
  });

  test('rejects text that is not JSON', () => {
    expect(() => parseKevFeed('<html>Access denied</html>')).toThrow('not valid JSON');
  });

  test.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['an object without the array', '{"title":"CISA"}'],
    [
      'a vulnerabilities value that is not an array',
      '{"vulnerabilities":{"cveID":"CVE-2021-44228"}}',
    ],
  ])('rejects a payload that is %s', (_name, payload) => {
    expect(() => parseKevFeed(payload)).toThrow('no vulnerabilities array');
  });

  test('drops entries whose cveID is not a CVE id and keeps the valid ones', () => {
    const ids = parseKevFeed(
      feed([
        { cveID: 'CVE-2021-44228' },
        { cveID: 'GHSA-xxxx-yyyy-zzzz' },
        { cveID: 'CVE-21-1' },
        { cveID: 'CVE-2021-123' },
        { cveID: 'cve-2021-44228x' },
        { cveID: 'CVE-2021-44228x' },
        { cveID: 'xCVE-2020-0003' },
        { cveID: 12345 },
        { cveID: null },
        { other: 'CVE-2020-0001' },
        'CVE-2020-0002',
        null,
      ]),
    );

    expect(ids).toEqual(['CVE-2021-44228']);
  });

  test('rejects a feed with no valid entry so a broken mirror cannot empty the catalog', () => {
    expect(() => parseKevFeed(feed([]))).toThrow('no valid CVE entries');
    expect(() => parseKevFeed(feed([{ cveID: 'nope' }]))).toThrow('no valid CVE entries');
  });

  test('enforces the size cap, by bytes', () => {
    const entries = Array.from({ length: 50 }, (_unused, index) => ({
      cveID: `CVE-2021-${String(10000 + index)}`,
    }));
    const payload = feed(entries);

    expect(() => parseKevFeed(payload, Buffer.byteLength(payload) - 1)).toThrow('larger than');
    expect(parseKevFeed(payload, Buffer.byteLength(payload))).toHaveLength(50);
  });

  test('caps the feed at 20 MB by default', () => {
    expect(KEV_MAX_FEED_BYTES).toBe(20 * 1024 * 1024);
    expect(() => parseKevFeed(' '.repeat(KEV_MAX_FEED_BYTES + 1))).toThrow('larger than');
  });
});

describe('the catalog', () => {
  test('is inactive until set, and flags nothing', () => {
    expect(isKevCatalogActive()).toBe(false);
    expect(isKevListed('CVE-2021-44228')).toBe(false);
    expect(countKevFindings([{ id: 'CVE-2021-44228' }])).toBe(0);
  });

  test('an empty catalog is inactive', () => {
    setKevCatalog([]);

    expect(isKevCatalogActive()).toBe(false);
  });

  test('flags a listed id however it is cased or padded, and nothing else', () => {
    setKevCatalog(['CVE-2021-44228']);

    expect(isKevCatalogActive()).toBe(true);
    expect(isKevListed('CVE-2021-44228')).toBe(true);
    expect(isKevListed(' cve-2021-44228 ')).toBe(true);
    expect(isKevListed('CVE-2021-44229')).toBe(false);
    expect(isKevListed(undefined)).toBe(false);
    expect(isKevListed(44228)).toBe(false);
  });

  test('counts the listed findings', () => {
    setKevCatalog(['CVE-2021-44228', 'CVE-2022-0001']);

    expect(
      countKevFindings([
        { id: 'CVE-2021-44228' },
        { id: 'CVE-2021-44228' },
        { id: 'CVE-2020-9999' },
        { id: 'CVE-2022-0001' },
      ]),
    ).toBe(3);
    expect(countKevFindings(undefined)).toBe(0);
  });

  test('marks listed findings kev: true and leaves the others as they are', () => {
    setKevCatalog(['CVE-2021-44228']);
    const clean = { id: 'CVE-2020-9999', severity: 'LOW' };
    const listed = { id: 'CVE-2021-44228', severity: 'MEDIUM' };

    const annotated = annotateKevFindings([listed, clean]);

    expect(annotated).toEqual([{ ...listed, kev: true }, clean]);
    expect(annotated[1]).toBe(clean);
    expect(listed).not.toHaveProperty('kev');
  });

  test('skips findings that are null or missing', () => {
    setKevCatalog(['CVE-2021-44228']);
    const findings = [null, undefined, { id: 'CVE-2021-44228' }] as unknown as { id?: unknown }[];

    expect(countKevFindings(findings)).toBe(1);
    expect(annotateKevFindings(findings)).toEqual([
      null,
      undefined,
      { id: 'CVE-2021-44228', kev: true },
    ]);
  });

  test('returns the same array when no catalog is loaded', () => {
    const findings = [{ id: 'CVE-2021-44228' }];

    expect(annotateKevFindings(findings)).toBe(findings);
  });

  test('a refreshed catalog changes the flags of the same findings', () => {
    const findings = [{ id: 'CVE-2021-44228' }];
    setKevCatalog(['CVE-2020-0001']);
    expect(countKevFindings(findings)).toBe(0);

    setKevCatalog(['CVE-2021-44228']);
    expect(countKevFindings(findings)).toBe(1);
  });
});
