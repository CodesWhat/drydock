import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import {
  isHttpLinkTemplate,
  leadingNumericComponents,
  preserveComponent,
  renderLinkTemplate,
  toHttpLink,
} from './link-template.js';

const PLACEHOLDER_SHAPE = /^\w+(?::\d{1,2})?$/;
const HOSTILE_KEYS = [
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__proto__',
  '__defineGetter__',
  '__lookupGetter__',
  'prototype',
];

/** Text that can sit inside `${...}` without opening or closing a second placeholder. */
const placeholderBody = fc
  .string({ maxLength: 40 })
  .filter((body) => !body.includes('}') && !body.includes('${') && !PLACEHOLDER_SHAPE.test(body));

const variableMap = fc.dictionary(
  fc.stringMatching(/^[a-z]\w{0,8}$/),
  fc.string({ maxLength: 20 }),
  {
    maxKeys: 5,
  },
);

/** Placeholder-heavy templates mixed with arbitrary text. */
const template = fc
  .array(
    fc.oneof(
      fc.string({ maxLength: 12 }),
      fc.constantFrom('${', '}', '$', '${}', '${a}', '${a:5}', '${a:123}', '${1+1}', '${a.b}'),
      fc.stringMatching(/^\$\{\w{1,6}(:\d{1,3})?\}$/),
      placeholderBody.map((body) => `\${${body}}`),
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(''));

describe('link-template fuzz tests', () => {
  it('renders the documented placeholder forms', () => {
    expect(renderLinkTemplate('https://x/${major}/${minor:3}', { major: '2', minor: '7' })).toBe(
      'https://x/2/007',
    );
  });

  fcTest.prop([fc.string({ maxLength: 200 }), fc.dictionary(fc.string(), fc.string())])(
    'renderLinkTemplate never throws on arbitrary templates and variable maps',
    (text, variables) => {
      expect(typeof renderLinkTemplate(text, variables)).toBe('string');
    },
  );

  fcTest.prop([template, variableMap])(
    'renderLinkTemplate never throws on placeholder-heavy templates',
    (text, variables) => {
      expect(typeof renderLinkTemplate(text, variables)).toBe('string');
    },
  );

  fcTest.prop([
    placeholderBody,
    fc.stringMatching(/^[a-z/:.?=&-]{0,10}$/),
    fc.stringMatching(/^[a-z/:.?=&-]{0,10}$/),
  ])(
    'a placeholder that is not the exact ${key} or ${key:N} shape stays literal and is never evaluated',
    (body, before, after) => {
      const text = `${before}\${${body}}${after}`;
      expect(renderLinkTemplate(text, { a: '1', b: '2' })).toBe(text);
    },
  );

  it('keeps expression-looking placeholders as literal text', () => {
    for (const expression of [
      '${1+1}',
      '${process.env.HOME}',
      '${(() => 1)()}',
      '${a.b}',
      '${a:x}',
      '${a:123}',
      '${a b}',
      '${ a }',
      '${}',
      '${constructor.constructor("return 1")()}',
    ]) {
      expect(renderLinkTemplate(expression, { a: '1' })).toBe(expression);
    }
  });

  fcTest.prop([fc.constantFrom(...HOSTILE_KEYS), fc.option(fc.integer({ min: 0, max: 99 }))])(
    'keys that only exist on Object.prototype render as empty text',
    (key, width) => {
      const placeholder = width === null ? `\${${key}}` : `\${${key}:${width}}`;
      expect(renderLinkTemplate(`a${placeholder}b`, {})).toBe('ab');
      expect(renderLinkTemplate(`a${placeholder}b`, { other: 'x' })).toBe('ab');
    },
  );

  fcTest.prop([fc.stringMatching(/^\w{1,12}$/), variableMap])(
    'an unknown key renders as empty and never the key name or a prototype member',
    (key, variables) => {
      fc.pre(!Object.hasOwn(variables, key));
      expect(renderLinkTemplate(`<\${${key}}>`, variables)).toBe('<>');
      expect(renderLinkTemplate(`<\${${key}:9}>`, variables)).toBe('<>');
    },
  );

  fcTest.prop([fc.string({ maxLength: 30 }), fc.integer({ min: 0, max: 99 }), fc.boolean()])(
    '${k:N} padding never truncates the value',
    (value, width, zeroPrefixed) => {
      const widthText = zeroPrefixed && width < 10 ? `0${width}` : String(width);
      const rendered = renderLinkTemplate(`\${k:${widthText}}`, { k: value });
      expect(rendered.endsWith(value)).toBe(true);
      expect(rendered.length).toBeGreaterThanOrEqual(value.length);
      expect(rendered.length).toBe(
        /^\d+$/.test(value) ? Math.max(value.length, width) : value.length,
      );
      expect(rendered.slice(0, rendered.length - value.length)).toMatch(/^0*$/);
    },
  );

  fcTest.prop([fc.stringMatching(/^\d{1,30}$/), fc.integer({ min: 0, max: 99 })])(
    'digit values pad to exactly the requested width or stay as they are',
    (digits, width) => {
      const rendered = renderLinkTemplate(`\${k:${width}}`, { k: digits });
      expect(rendered.length).toBe(Math.max(digits.length, width));
      expect(Number(rendered)).toBe(Number(digits));
    },
  );

  fcTest.prop([template, fc.constantFrom('${b}', '${b:3}', '${a}', '${${b}}', '${constructor}')])(
    'a substituted value is inserted once and never expanded again',
    (text, value) => {
      const variables = { a: value, b: 'X' };
      const rendered = renderLinkTemplate(text, variables);
      expect(renderLinkTemplate('<${a}>', variables)).toBe(`<${value}>`);
      expect(typeof rendered).toBe('string');
    },
  );

  fcTest.prop([template, variableMap])(
    'rendering output that has no ${ again changes nothing',
    (text, variables) => {
      const rendered = renderLinkTemplate(text, variables);
      fc.pre(!rendered.includes('${'));
      expect(renderLinkTemplate(rendered, variables)).toBe(rendered);
    },
  );

  fcTest.prop([fc.string({ maxLength: 200 })])(
    'toHttpLink never throws and only returns the input unchanged when it is an http(s) URL',
    (rendered) => {
      const link = toHttpLink(rendered);
      if (link === undefined) {
        return;
      }
      expect(link).toBe(rendered);
      expect(rendered).not.toMatch(/[\s\p{Cc}]/u);
      expect(['http:', 'https:']).toContain(new URL(link).protocol);
    },
  );

  fcTest.prop([
    fc.constantFrom(
      'http://',
      'https://',
      'HTTPS://',
      'javascript:',
      'data:text/html,',
      'file://',
      'ftp://',
      'vbscript:',
      '//',
      ' https://',
      'https:\n//',
      'blob:https://',
      '\u0000https://',
    ),
    fc.string({ maxLength: 40 }),
  ])(
    'toHttpLink refuses every non-http(s) scheme and any whitespace or control character',
    (scheme, rest) => {
      const link = toHttpLink(`${scheme}${rest}`);
      if (link !== undefined) {
        expect(link).toMatch(/^https?:\/\//i);
        expect(link).not.toMatch(/[\s\p{Cc}]/u);
      }
    },
  );

  fcTest.prop([template, variableMap])(
    'a template that opens with http(s) renders to an http(s) link or undefined',
    (text, variables) => {
      const body = `https://example.com/${text}`;
      expect(isHttpLinkTemplate(body)).toBe(true);
      const link = toHttpLink(renderLinkTemplate(body, variables));
      if (link !== undefined) {
        expect(['http:', 'https:']).toContain(new URL(link).protocol);
      }
    },
  );

  fcTest.prop([fc.string({ maxLength: 60 })])(
    'isHttpLinkTemplate agrees with a literal http(s):// prefix',
    (text) => {
      expect(isHttpLinkTemplate(text)).toBe(/^https?:\/\//i.test(text));
    },
  );

  fcTest.prop([fc.string({ maxLength: 60 })])(
    'leadingNumericComponents returns at most three digit-only components and never throws',
    (version) => {
      const components = leadingNumericComponents(version);
      expect(components.length).toBeLessThanOrEqual(3);
      for (const component of components) {
        if (component !== undefined) {
          expect(component).toMatch(/^\d+$/);
        }
      }
    },
  );

  fcTest.prop([fc.option(fc.stringMatching(/^\d{1,15}$/), { nil: undefined }), fc.nat()])(
    'preserveComponent returns the written digits only when they are the parsed number',
    (written, parsed) => {
      const result = preserveComponent(written, parsed);
      expect(result).toBe(
        written !== undefined && Number(written) === parsed ? written : String(parsed),
      );
      expect(Number(result)).toBe(parsed);
    },
  );
});
