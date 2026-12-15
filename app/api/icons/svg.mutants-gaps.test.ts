import { expect, test } from 'vitest';

import { sanitizeSvgPayload } from './svg.js';

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';

function sanitizeRect(attributes: string) {
  return sanitizeSvgPayload(
    Buffer.from(`<svg ${SVG_NS}><rect ${attributes}/></svg>`, 'utf8'),
  ).toString('utf8');
}

test('a decoded newline inside url() keeps the reference from being read as one', () => {
  // `.` in the url() pattern stops at a newline, so a reference broken by one has no match to
  // judge and the value is kept. It stays escaped text in the output, so the browser never sees
  // a newline inside url(). Pinned as is: the entity has to be decoded to reach this branch.
  expect(sanitizeRect('fill="url(http:&amp;newline;//evil)"')).toBe(
    `<svg ${SVG_NS}><rect fill="url(http:&amp;newline;//evil)"/></svg>`,
  );
});

test('a decoded newline next to the whitespace around the url is still judged', () => {
  expect(sanitizeRect('fill="url(&amp;newline;http://evil)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  expect(sanitizeRect('fill="url(http://evil&amp;newline;)"')).toBe(`<svg ${SVG_NS}><rect/></svg>`);
});

test('a decoded tab inside the url word keeps the value from being read as a reference', () => {
  // Same shape as the newline case: the decoded text is u<TAB>rl(, which is no url( to judge. The
  // value stays escaped text in the output, so the browser does not read it as one either.
  expect(sanitizeRect('fill="u&amp;tab;rl(http://evil)"')).toBe(
    `<svg ${SVG_NS}><rect fill="u&amp;tab;rl(http://evil)"/></svg>`,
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
