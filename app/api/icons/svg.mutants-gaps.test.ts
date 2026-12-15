import { expect, test } from 'vitest';

import { sanitizeSvgPayload } from './svg.js';

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';

function sanitizeRect(attributes: string) {
  return sanitizeSvgPayload(
    Buffer.from(`<svg ${SVG_NS}><rect ${attributes}/></svg>`, 'utf8'),
  ).toString('utf8');
}

test('a decoded newline inside url() does not hide a remote reference', () => {
  expect(sanitizeRect('fill="url(http:&amp;newline;//evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('fill="url(http:&#10;//evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('color="url(http:&#13;&#10;//evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('a decoded newline next to the whitespace around the url is still judged', () => {
  expect(sanitizeRect('fill="url(&amp;newline;http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('fill="url(http://evil&amp;newline;)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('a decoded tab inside the url word does not hide a remote reference', () => {
  expect(sanitizeRect('fill="u&amp;tab;rl(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('fill="u&#9;rl(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('color="u&#9;rl(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('whitespace or control characters splitting url( or sitting inside the reference are judged', () => {
  expect(sanitizeRect('color="ur&#10;l(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('color="url&#1;(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('color="url(&#32;&#9;h&#9;ttp://evil)"')).toBe(
    `<svg ${SVG_NS}><rect/></svg>`,
  );
  expect(sanitizeRect('stroke="U&#32;RL(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('a url( only visible after character reference decoding is judged on any attribute', () => {
  expect(sanitizeRect('color="u&amp;#114;l(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('color="u&#114;l(http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('stop-color="&#117;rl(//evil/x)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('local url() references survive, including ones padded or split by whitespace', () => {
  expect(sanitizeRect('fill="url(#grad)"')).toBe(`<svg ${SVG_NS}><rect fill="url(#grad)"/></svg>`);
  expect(sanitizeRect('color="url(#a)"')).toBe(`<svg ${SVG_NS}><rect color="url(#a)"/></svg>`);
  expect(sanitizeRect(`fill="url( '#a' )"`)).toBe(
    `<svg ${SVG_NS}><rect fill="url( &apos;#a&apos; )"/></svg>`,
  );
  expect(sanitizeRect('href="#id"')).toBe(`<svg ${SVG_NS}><rect href="#id"/></svg>`);
  expect(sanitizeRect('color="u&#9;rl(#a)"')).toBe(
    `<svg ${SVG_NS}><rect color="u&amp;#9;rl(#a)"/></svg>`,
  );
});

test('a decoded tab inside url() does not hide a remote reference', () => {
  expect(sanitizeRect('fill="url(http:&amp;tab;//evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('a tab or newline spelled out between the letters of a scheme is still caught', () => {
  expect(sanitizeRect('href="java&amp;tab;script:alert(1)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('href="java&amp;newline;script:alert(1)"')).toBe(
    `<svg ${SVG_NS}><rect/></svg>`,
  );
});
