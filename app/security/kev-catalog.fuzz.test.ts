import { fc, test as fcTest } from '@fast-check/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  annotateKevFindings,
  countKevFindings,
  isKevListed,
  parseKevFeed,
  setKevCatalog,
} from './kev-catalog.js';

const FEED_ERROR =
  /^KEV feed (is larger than \d+ bytes|is not valid JSON|has no vulnerabilities array|has no valid CVE entries)$/;
const CVE_ID = /^CVE-\d{4}-\d{4,}$/;

afterEach(() => {
  setKevCatalog(undefined);
});

function outcome(text: string, maxBytes?: number): string[] | Error {
  try {
    return parseKevFeed(text, maxBytes);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('Error');
    expect((error as Error).message).toMatch(FEED_ERROR);
    return error as Error;
  }
}

const cveId = fc
  .tuple(fc.stringMatching(/^\d{4}$/), fc.stringMatching(/^\d{4,8}$/))
  .map(([year, number]) => `CVE-${year}-${number}`);

const oddId = fc.oneof(
  fc.constantFrom('', 'CVE-21-1', 'CVE-2021-123', 'cve-2021-44228', 'CVE-2021-44228x', 'GHSA-a-b'),
  fc.string({ unit: 'binary', maxLength: 20 }),
  fc.jsonValue(),
);

const extras = fc.dictionary(
  fc.oneof(fc.constantFrom('dateAdded', 'dueDate', 'notes', 'cwes', 'CVEID'), fc.string()),
  fc.jsonValue(),
  { maxKeys: 4 },
);

const validEntry = fc.tuple(extras, cveId).map(([rest, id]) => ({ ...rest, cveID: id }));
const oddEntry = fc.oneof(
  fc.jsonValue(),
  extras,
  fc.tuple(extras, oddId).map(([rest, id]) => ({ ...rest, cveID: id })),
);

const feedDocument = fc
  .tuple(
    extras,
    fc.array(validEntry, { minLength: 1, maxLength: 6 }),
    fc.array(oddEntry, { maxLength: 6 }),
  )
  .map(([rest, valid, odd]) => ({
    valid,
    text: JSON.stringify({ ...rest, vulnerabilities: [...odd, ...valid, ...odd] }),
  }));

describe('KEV feed parsing fuzz tests', () => {
  it('keeps the documented example', () => {
    expect(parseKevFeed('{"vulnerabilities":[{"cveID":"CVE-2021-44228"}]}')).toEqual([
      'CVE-2021-44228',
    ]);
  });

  fcTest.prop([
    fc.oneof(
      fc.string({ unit: 'binary', maxLength: 300 }),
      fc.json(),
      fc
        .oneof(fc.array(oddEntry, { maxLength: 6 }), fc.jsonValue())
        .map((vulnerabilities) => JSON.stringify({ vulnerabilities })),
    ),
  ])('any text gives ids or a documented error', (text) => {
    const result = outcome(text);
    if (Array.isArray(result)) {
      expect(result.length).toBeGreaterThan(0);
      expect(new Set(result).size).toBe(result.length);
      for (const id of result) {
        expect(id).toMatch(CVE_ID);
      }
    }
  });

  fcTest.prop([feedDocument])(
    'a valid feed with extra and odd fields still yields every well-formed id',
    ({ text, valid }) => {
      const ids = parseKevFeed(text);
      for (const entry of valid) {
        expect(ids).toContain(entry.cveID);
      }
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) {
        expect(id).toMatch(CVE_ID);
      }
      setKevCatalog(ids);
      expect(countKevFindings(valid.map((entry) => ({ id: entry.cveID })))).toBe(valid.length);
    },
  );

  fcTest.prop([feedDocument, fc.nat()])(
    'a feed cut anywhere is rejected as not valid JSON',
    ({ text }, cut) => {
      const result = outcome(text.slice(0, cut % text.length));
      expect((result as Error).message).toBe('KEV feed is not valid JSON');
    },
  );

  // The smallest feed is 47 bytes, so the cap stays positive.
  fcTest.prop([feedDocument, fc.integer({ min: 1, max: 40 })])(
    'the byte cap rejects a feed that is over it',
    ({ text }, under) => {
      const size = Buffer.byteLength(text, 'utf8');
      const result = outcome(text, size - under);
      expect((result as Error).message).toBe(`KEV feed is larger than ${size - under} bytes`);
      expect(outcome(text, size)).toBeInstanceOf(Array);
    },
  );

  fcTest.prop([
    fc.array(cveId, { minLength: 1, maxLength: 5 }),
    fc.array(fc.oneof(fc.anything(), fc.record({ id: fc.oneof(cveId, fc.anything()) })), {
      maxLength: 8,
    }),
  ])('matching odd findings never throws and never drops one', (ids, findings) => {
    setKevCatalog(ids);
    const list = findings as { id?: unknown }[];
    const annotated = annotateKevFindings(list);
    expect(annotated).toHaveLength(list.length);
    expect(countKevFindings(list)).toBeLessThanOrEqual(list.length);
    for (const id of ids) {
      expect(isKevListed(id.toLowerCase())).toBe(true);
    }
  });
});
