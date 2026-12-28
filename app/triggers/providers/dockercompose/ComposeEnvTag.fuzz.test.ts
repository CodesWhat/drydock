import { createHash } from 'node:crypto';
import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  type ComposeEnvTagRefusalCode,
  parseComposeEnvEntries,
  replaceComposeEnvValue,
  resolveComposeEnvTagUpdate,
} from './ComposeEnvTag.js';

const TARGET = 'TAG';

// The same grammar resolveComposeEnvTagUpdate enforces on a new tag.
const tagValue = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,20}$/);

const REFUSAL_CODES: ReadonlySet<ComposeEnvTagRefusalCode> = new Set([
  'no-env-file',
  'invalid-tag',
  'service-not-found',
  'image-not-interpolated',
  'unsupported-interpolation',
  'variable-in-process-env',
  'variable-used-outside-image-tag',
  'env-file-unreadable',
  'env-file-outside-stack',
  'env-file-not-regular',
  'variable-not-in-env-file',
  'variable-duplicated',
  'env-value-unsupported',
  'env-file-not-writable',
  'env-file-drifted',
  'digest-update-not-stageable',
]);

// Keys that must never be touched when the target is TAG, including near misses.
const otherKey = fc.constantFrom(
  'A',
  'B_C',
  'TAG_OLD',
  'MYTAG',
  'TAGS',
  'tag',
  'x.y-z',
  'REGISTRY',
);

const lineDecor = fc.record({
  lead: fc.constantFrom('', '  ', '\t'),
  exported: fc.boolean(),
  preSep: fc.constantFrom('', ' '),
  sep: fc.constantFrom('=', ':'),
  postSep: fc.constantFrom('', ' ', '  '),
});

const valueSpec = fc.oneof(
  fc.record({
    quote: fc.constant('plain' as const),
    body: fc.stringMatching(/^[A-Za-z0-9_.-]{1,12}$/),
    trailing: fc.constantFrom('', '   '),
    comment: fc.constantFrom('', ' # pinned', '\t# x'),
  }),
  fc.record({
    quote: fc.constantFrom('single' as const, 'double' as const),
    body: fc.stringMatching(/^[A-Za-z0-9_. -]{0,12}$/),
    trailing: fc.constantFrom('', ' '),
    comment: fc.constantFrom('', ' # c'),
  }),
);
type ValueSpec = typeof valueSpec extends fc.Arbitrary<infer T> ? T : never;
type LineDecor = typeof lineDecor extends fc.Arbitrary<infer T> ? T : never;

function renderAssignment(decor: LineDecor, key: string, spec: ValueSpec, value: string): string {
  const mark = spec.quote === 'single' ? "'" : spec.quote === 'double' ? '"' : '';
  return (
    `${decor.lead}${decor.exported ? 'export ' : ''}${key}${decor.preSep}${decor.sep}` +
    `${decor.postSep}${mark}${value}${mark}${spec.trailing}${spec.comment}`
  );
}

// A decoy group is a few lines that never assign TAG, but some of them look as
// if they do: a comment mentioning it and a quoted value spanning lines whose
// middle line reads `TAG=inner`.
const decoyGroup = fc.oneof(
  fc.constantFrom('', '   ').map((line) => [line]),
  fc.constantFrom('# TAG=old', '#TAG=old', '  # note: TAG=1.0').map((line) => [line]),
  fc
    .tuple(otherKey, lineDecor, valueSpec)
    .map(([key, decor, spec]) => [renderAssignment(decor, key, spec, spec.body)]),
  fc
    .tuple(fc.constantFrom("'", '"'), fc.constantFrom('', ' # after'))
    .map(([quote, tail]) => [`NOTE=${quote}first`, 'TAG=inner', `${quote}${tail}`]),
);

const envSpec = fc.record({
  before: fc.array(decoyGroup, { maxLength: 5 }),
  after: fc.array(decoyGroup, { maxLength: 5 }),
  decor: lineDecor,
  value: valueSpec,
  newline: fc.constantFrom('\n', '\r\n'),
  finalNewline: fc.boolean(),
});
type EnvSpec = typeof envSpec extends fc.Arbitrary<infer T> ? T : never;

function renderEnv(spec: EnvSpec, value: string): { text: string; targetIndex: number } {
  const head = spec.before.flat();
  const lines = [
    ...head,
    renderAssignment(spec.decor, TARGET, spec.value, value),
    ...spec.after.flat(),
  ];
  const text = lines.join(spec.newline);
  return { text: spec.finalNewline ? `${text}${spec.newline}` : text, targetIndex: head.length };
}

// Raw text that leans on the characters the parser branches on, so quotes,
// escapes, comments and line endings collide far more often than in random
// unicode.
const envToken = fc.constantFrom(
  'TAG',
  'A',
  '=',
  ':',
  '"',
  "'",
  '\\',
  '\n',
  '\r\n',
  '\r',
  ' ',
  '\t',
  '#',
  'export ',
  '1.0.0',
  '.',
  '-',
);
const envLikeText = fc.array(envToken, { maxLength: 40 }).map((tokens) => tokens.join(''));
const anyEnvText = fc.oneof(
  envLikeText,
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.string({ maxLength: 200 }),
);

describe('compose .env tag parse and rewrite fuzz tests', () => {
  it('rewrites a single assignment and keeps the rest of the file', () => {
    expect(
      replaceComposeEnvValue('# head\r\nTAG="1.0.0" # pinned\r\nB=2\r\n', 'TAG', '2.0.0'),
    ).toBe('# head\r\nTAG="2.0.0" # pinned\r\nB=2\r\n');
  });

  fcTest.prop([envSpec, tagValue])(
    'a rewrite changes only the target line and keeps every other line byte-identical',
    (spec, newTag) => {
      const original = renderEnv(spec, spec.value.body);
      const expected = renderEnv(spec, newTag);

      const updated = replaceComposeEnvValue(original.text, TARGET, newTag);

      expect(updated).toBeDefined();
      const updatedLines = (updated as string).split('\n');
      const originalLines = original.text.split('\n');
      expect(updatedLines).toHaveLength(originalLines.length);
      updatedLines.forEach((line, index) => {
        if (index !== original.targetIndex) expect(line).toBe(originalLines[index]);
      });
      expect(updated).toBe(expected.text);
      expect((updated as string).includes('\r\n')).toBe(original.text.includes('\r\n'));
      expect((updated as string).endsWith(spec.newline)).toBe(original.text.endsWith(spec.newline));
    },
  );

  fcTest.prop([envSpec, tagValue])(
    'rewrite then parse gives back the new value and leaves every other entry alone',
    (spec, newTag) => {
      const original = renderEnv(spec, spec.value.body).text;
      const updated = replaceComposeEnvValue(original, TARGET, newTag) as string;

      const before = parseComposeEnvEntries(original);
      const after = parseComposeEnvEntries(updated);
      const targets = after.filter((entry) => entry.name === TARGET);
      expect(targets.at(-1)).toEqual({ name: TARGET, value: newTag });
      // The decoy `TAG=inner` sits inside a quoted value, so it is not an entry.
      expect(targets).toHaveLength(1);
      const firstTarget = before.findIndex((entry) => entry.name === TARGET);
      expect(after).toEqual(
        before.map((entry, index) => (index === firstTarget ? { ...entry, value: newTag } : entry)),
      );
    },
  );

  fcTest.prop([envSpec, tagValue])(
    'rewriting to the value the file already holds is a no-op',
    (spec, newTag) => {
      const original = renderEnv(spec, spec.value.body).text;
      const once = replaceComposeEnvValue(original, TARGET, newTag) as string;
      expect(replaceComposeEnvValue(once, TARGET, newTag)).toBe(once);
      // And the file's own current value is already a fixed point.
      expect(replaceComposeEnvValue(original, TARGET, spec.value.body)).toBe(original);
    },
  );

  fcTest.prop([envSpec, tagValue])(
    'a key the file does not assign is not replaced',
    (spec, newTag) => {
      const { text } = renderEnv(spec, spec.value.body);
      expect(replaceComposeEnvValue(text, 'MISSING_KEY', newTag)).toBeUndefined();
    },
  );

  fcTest.prop([anyEnvText])(
    'parsing arbitrary text never throws and reports named entries',
    (text) => {
      const entries = parseComposeEnvEntries(text);
      expect(Array.isArray(entries)).toBe(true);
      for (const entry of entries) {
        expect(entry.name).toMatch(/^[A-Za-z_][A-Za-z0-9_.-]*$/);
        expect(entry.value === undefined || typeof entry.value === 'string').toBe(true);
      }
    },
  );

  fcTest.prop([anyEnvText, tagValue])(
    'rewriting arbitrary text either declines or produces text that parses to the new value',
    (text, newTag) => {
      // Neither function documents a throw, so any exception fails the property.
      const updated = replaceComposeEnvValue(text, TARGET, newTag);
      if (updated === undefined) return;

      const before = parseComposeEnvEntries(text);
      const after = parseComposeEnvEntries(updated);
      const firstTarget = before.findIndex((entry) => entry.name === TARGET);
      expect(firstTarget).toBeGreaterThanOrEqual(0);
      expect(after).toEqual(
        before.map((entry, index) => (index === firstTarget ? { ...entry, value: newTag } : entry)),
      );
      expect(replaceComposeEnvValue(updated, TARGET, newTag)).toBe(updated);
    },
  );

  fcTest.prop([anyEnvText, fc.oneof(tagValue, fc.string({ maxLength: 20 }))])(
    'resolving an update never throws, only refuses with a known code, and a success can always be written',
    async (text, newTag) => {
      const composeDocuments = [{ services: { web: { image: `ghcr.io/acme/web:\${${TARGET}}` } } }];
      const result = await resolveComposeEnvTagUpdate(
        { composeDocuments, service: 'web', newTag, envFile: '/stack/.env', processEnv: {} },
        { readFile: async () => text, access: async () => undefined },
      );

      if (!result.ok) {
        expect(REFUSAL_CODES.has(result.code), result.code).toBe(true);
        expect(result.reason.length).toBeGreaterThan(0);
        return;
      }
      expect(result.variable).toBe(TARGET);
      expect(result.nextValue).toBe(newTag);
      expect(result.services).toEqual(['web']);
      expect(result.fingerprint).toBe(createHash('sha256').update(text).digest('hex'));
      // stageComposeEnvTagUpdate casts this call to string on the strength of
      // the resolution having succeeded.
      expect(replaceComposeEnvValue(text, result.variable, result.nextValue)).toBeTypeOf('string');
    },
  );
});
