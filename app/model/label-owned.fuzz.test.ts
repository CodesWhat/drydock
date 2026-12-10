import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  composeAgentEnforcedRouting,
  isEntryPermittedByDeclared,
  LABEL_OWNED_FIELDS,
  parseDeclaredRoutingEntries,
  parseLabelOverrideFields,
  parseLabelOwnedState,
} from './label-owned.js';

const KNOWN_FIELDS = LABEL_OWNED_FIELDS.map((spec) => spec.field) as string[];
const SOURCES = ['override', 'label', 'compose', 'watcher', 'default', 'unset'];
const DECLARED_SOURCES = SOURCES.filter((source) => source !== 'override');

// JSON.parse output only: stored documents and request bodies never carry other shapes.
const jsonArb = fc.oneof(fc.jsonValue(), fc.json(), fc.string());

const entryArb = fc.record({
  value: fc.oneof(fc.string(), fc.array(fc.string(), { maxLength: 4 }), fc.jsonValue()),
  updatedAt: fc.oneof(fc.string(), fc.jsonValue()),
  updatedBy: fc.oneof(fc.string(), fc.jsonValue()),
});
const fieldsDocumentArb = fc.dictionary(
  fc.oneof(fc.constantFrom(...KNOWN_FIELDS), fc.string()),
  entryArb,
);

describe('model/label-owned fuzz tests', () => {
  it('reads an unparseable document as one invalid marker', () => {
    expect(parseLabelOverrideFields('{')).toEqual({
      fields: {},
      invalid: [{ field: '*', reason: 'not valid JSON' }],
    });
  });

  fcTest.prop([jsonArb])('parseLabelOverrideFields never throws on arbitrary documents', (raw) => {
    const { fields, invalid } = parseLabelOverrideFields(raw);
    expect(typeof fields).toBe('object');
    expect(Array.isArray(invalid)).toBe(true);
  });

  fcTest.prop([fieldsDocumentArb])(
    'every field parseLabelOverrideFields keeps is a registry field with a well-formed entry, and the rest are reported',
    (document) => {
      const { fields, invalid } = parseLabelOverrideFields(document);
      for (const [name, entry] of Object.entries(fields)) {
        expect(KNOWN_FIELDS).toContain(name);
        expect(typeof entry.updatedAt).toBe('string');
        expect(typeof entry.updatedBy).toBe('string');
        const spec = LABEL_OWNED_FIELDS.find((candidate) => candidate.field === name);
        if (spec?.kind === 'text' || spec?.kind === 'icon') {
          expect(typeof entry.value === 'string' && entry.value.length > 0).toBe(true);
        } else if (spec?.kind === 'action') {
          expect(['update', 'restart']).toContain(entry.value);
        } else {
          expect(Array.isArray(entry.value)).toBe(true);
          for (const item of entry.value as unknown[]) {
            expect(typeof item === 'string' && item.length > 0).toBe(true);
          }
        }
      }
      // Nothing is silently dropped: each input key is either kept or reported.
      const reported = new Set(invalid.map((item) => item.field));
      for (const name of Object.keys(document)) {
        expect(name in fields || reported.has(name)).toBe(true);
      }
      for (const name of Object.keys(fields)) {
        expect(reported.has(name)).toBe(false);
      }
    },
  );

  fcTest.prop([jsonArb])(
    'parseLabelOwnedState never throws and always returns a well-formed state',
    (raw) => {
      const { state, unknown } = parseLabelOwnedState(raw);
      expect(state.v).toBe(1);
      for (const field of KNOWN_FIELDS) {
        expect(SOURCES).toContain((state.sources as Record<string, string>)[field]);
        expect(DECLARED_SOURCES).toContain(
          (state.declaredSources as Record<string, string>)[field],
        );
      }
      for (const field of unknown) {
        expect(KNOWN_FIELDS).toContain(field);
        expect((state.sources as Record<string, string>)[field]).toBe('unset');
      }
      for (const [field, value] of Object.entries(state.declared)) {
        expect(KNOWN_FIELDS).toContain(field);
        expect(
          typeof value === 'string' ||
            (Array.isArray(value) && value.every((v) => typeof v === 'string')),
        ).toBe(true);
      }
    },
  );

  fcTest.prop([fc.option(fc.string(), { nil: undefined })])(
    'parseDeclaredRoutingEntries never throws on arbitrary label text',
    (declared) => {
      const entries = parseDeclaredRoutingEntries(declared);
      for (const entry of entries) {
        expect(typeof entry).toBe('string');
      }
    },
  );

  fcTest.prop([fc.string(), fc.option(fc.string(), { nil: undefined })])(
    'isEntryPermittedByDeclared never throws and refuses everything when nothing is declared',
    (entry, declared) => {
      expect(typeof isEntryPermittedByDeclared(entry, declared)).toBe('boolean');
      expect(isEntryPermittedByDeclared(entry, undefined)).toBe(false);
    },
  );

  fcTest.prop([
    fc.constantFrom('actionTriggerInclude', 'actionTriggerExclude', 'actionTriggerAuto' as const),
    fc.option(fc.string(), { nil: undefined }),
    fc.array(fc.string(), { maxLength: 6 }),
  ])(
    'agent-enforced include/auto entries never widen past the declared list',
    (field, declared, entries) => {
      const composed = composeAgentEnforcedRouting(field, declared, entries);
      if (field !== 'actionTriggerExclude') {
        for (const entry of composed) {
          expect(entries).toContain(entry);
          expect(isEntryPermittedByDeclared(entry, declared)).toBe(true);
        }
      } else {
        // An exclude can only grow: the declared entries are always kept first.
        const declaredKeys = parseDeclaredRoutingEntries(declared);
        expect(
          parseDeclaredRoutingEntries(composed.join(',')).slice(0, declaredKeys.length),
        ).toEqual(declaredKeys);
      }
    },
  );
});
