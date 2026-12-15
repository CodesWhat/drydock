import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { sanitizeSvgPayload } from './svg.js';

const URL_REFERENCE_ATTRIBUTES = ['fill', 'stroke', 'clip-path', 'mask', 'href'] as const;

// One character spelled plainly, as a CSS hex escape (1 to 6 digits, either
// case, optional terminating space), or as a plain `\c` escape.
function spellCharacter(character: string) {
  const codePoint = character.codePointAt(0) as number;
  const hex = codePoint.toString(16);
  return fc.oneof(
    fc.constant(character),
    fc
      .tuple(fc.integer({ min: 0, max: 6 - hex.length }), fc.boolean(), fc.constantFrom('', ' '))
      .map(
        ([padding, upper, terminator]) =>
          `\\${'0'.repeat(padding)}${upper ? hex.toUpperCase() : hex}${terminator}`,
      ),
    // `\c` only means the character itself when c is not a hex digit.
    fc.constant(/[0-9a-f]/iu.test(character) ? character : `\\${character}`),
  );
}

const escapedUrlOpener = fc
  .tuple(...Array.from('url(').map(spellCharacter))
  .map((parts) => parts.join(''));

const escapedHostPath = fc
  .tuple(...Array.from('http://evil.example/x').map(spellCharacter))
  .map((parts) => parts.join(''));

// The CSS escape decoding a browser applies before it tokenizes `url(`.
function cssUnescape(value: string) {
  return value.replace(
    /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([^\n\r\f0-9a-f]))/giu,
    (_match, hex: string | undefined, literal: string | undefined) =>
      hex === undefined ? (literal as string) : String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

function attributeValues(svg: string) {
  return Array.from(svg.matchAll(/\s[\w:-]+="([^"]*)"/gu), (match) => match[1] as string);
}

function nonLocalUrlReferences(svg: string) {
  return attributeValues(svg)
    .flatMap((value) =>
      Array.from(cssUnescape(value).matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/giu), (m) => m[2]),
    )
    .filter((target) => !(target as string).trim().startsWith('#'));
}

describe('icons/svg fuzz', () => {
  fcTest.prop([
    fc.constantFrom(...URL_REFERENCE_ATTRIBUTES),
    escapedUrlOpener,
    escapedHostPath,
    fc.constantFrom('', 'fill:', 'none '),
  ])(
    'never emits a non-local url reference, however its url( is CSS-escaped',
    (attribute, opener, target, prefix) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" ${attribute}="${prefix}${opener}${target})"/></svg>`;

      const sanitized = sanitizeSvgPayload(Buffer.from(svg)).toString('utf8');

      expect(nonLocalUrlReferences(sanitized)).toEqual([]);
      expect(sanitized).not.toContain('\\');
      expect(sanitized).not.toContain('evil');
    },
  );

  // Whitespace and control characters, written literally or as a decimal or hex
  // character reference, dropped between the letters of `url(` and of the target.
  const splitter = fc.oneof(
    fc.constant(''),
    fc.constantFrom('\t', '\n', '\r', ' ', '\u0001', '\u000b', '\u001f'),
    fc.constantFrom('&#9;', '&#10;', '&#13;', '&#32;', '&#x9;', '&#xA;', '&#x1;', '&#x1F;'),
  );
  const splitSpelling = (text: string) =>
    fc.tuple(...Array.from(text).map(() => splitter)).map((gaps) =>
      Array.from(text)
        .map((character, index) => `${character}${gaps[index]}`)
        .join(''),
    );

  fcTest.prop([
    fc.constantFrom(...URL_REFERENCE_ATTRIBUTES),
    splitSpelling('url('),
    splitSpelling('http://evil.example/x'),
    fc.constantFrom('', 'fill:', 'none '),
  ])(
    'never emits a non-local url reference split by whitespace, control characters or entities',
    (attribute, opener, target, prefix) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" ${attribute}="${prefix}${opener}${target})"/></svg>`;

      let sanitized: string;
      try {
        sanitized = sanitizeSvgPayload(Buffer.from(svg)).toString('utf8');
      } catch {
        // Rejecting the whole payload is also safe.
        return;
      }

      const compact = Array.from(sanitized)
        .filter((character) => (character.codePointAt(0) as number) > 0x20)
        .join('')
        .toLowerCase();
      expect(compact).not.toContain('url(http');
      expect(compact).not.toContain('evil');
    },
  );

  fcTest.prop([fc.constantFrom(...URL_REFERENCE_ATTRIBUTES), fc.stringMatching(/^[a-z0-9]{1,8}$/)])(
    'keeps local url references intact',
    (attribute, id) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" ${attribute}="url(#${id})"/></svg>`;

      const sanitized = sanitizeSvgPayload(Buffer.from(svg)).toString('utf8');

      if (attribute === 'href') {
        // href only accepts a bare fragment, never a url() wrapper
        expect(sanitized).not.toContain('href=');
      } else {
        expect(sanitized).toContain(`${attribute}="url(#${id})"`);
      }
    },
  );
});
