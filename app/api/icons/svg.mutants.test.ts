import { sanitizeSvgPayload } from './svg.js';

const parseState = vi.hoisted(() => ({ override: undefined as unknown }));

vi.mock('fast-xml-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fast-xml-parser')>();
  class OverridableParser extends actual.XMLParser {
    parse(...args: Parameters<InstanceType<typeof actual.XMLParser>['parse']>) {
      return parseState.override === undefined ? super.parse(...args) : parseState.override;
    }
  }
  return { ...actual, XMLParser: OverridableParser };
});

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';

function sanitize(svg: string) {
  return sanitizeSvgPayload(Buffer.from(svg, 'utf8')).toString('utf8');
}

function sanitizeRect(attributes: string) {
  return sanitize(`<svg ${SVG_NS}><rect ${attributes}/></svg>`);
}

const STRIPPED_RECT = `<svg ${SVG_NS}><rect/></svg>`;

afterEach(() => {
  parseState.override = undefined;
});

describe('icons/svg element and attribute allowlists', () => {
  test('keeps every allowed element', () => {
    const elements = [
      'title',
      'desc',
      'defs',
      'g',
      'path',
      'circle',
      'ellipse',
      'line',
      'polyline',
      'polygon',
      'rect',
      'linearGradient',
      'radialGradient',
      'stop',
      'clipPath',
      'mask',
    ];
    const body = elements.map((element) => `<${element}/>`).join('');

    expect(sanitize(`<svg ${SVG_NS}>${body}</svg>`)).toBe(`<svg ${SVG_NS}>${body}</svg>`);
  });

  test('drops elements outside the allowlist along with their children', () => {
    expect(
      sanitize(
        `<svg ${SVG_NS}><script><rect/></script><use href="#a"/><image href="#a"/><style>x</style><rect/></svg>`,
      ),
    ).toBe(`<svg ${SVG_NS}><rect/></svg>`);
  });

  test('keeps every allowed attribute and camel-cases the five that need it', () => {
    const attributes: Array<[input: string, output: string, value: string]> = [
      ['aria-hidden', 'aria-hidden', 'true'],
      ['aria-label', 'aria-label', 'v'],
      ['aria-labelledby', 'aria-labelledby', 'v'],
      ['class', 'class', 'v'],
      ['clip-path', 'clip-path', 'url(#a)'],
      ['clip-rule', 'clip-rule', 'evenodd'],
      ['color', 'color', 'red'],
      ['cx', 'cx', '1'],
      ['cy', 'cy', '1'],
      ['d', 'd', 'M0 0'],
      ['fill', 'fill', 'url(#a)'],
      ['fill-opacity', 'fill-opacity', '1'],
      ['fill-rule', 'fill-rule', 'evenodd'],
      ['focusable', 'focusable', 'false'],
      ['gradientTransform', 'gradientTransform', 'v'],
      ['gradientUnits', 'gradientUnits', 'v'],
      ['height', 'height', '1'],
      ['href', 'href', '#a'],
      ['id', 'id', 'v'],
      ['mask', 'mask', 'url(#a)'],
      ['offset', 'offset', '1'],
      ['opacity', 'opacity', '1'],
      ['points', 'points', '0,0'],
      ['preserveAspectRatio', 'preserveAspectRatio', 'none'],
      ['r', 'r', '1'],
      ['role', 'role', 'img'],
      ['rx', 'rx', '1'],
      ['ry', 'ry', '1'],
      ['spreadMethod', 'spreadMethod', 'pad'],
      ['stop-color', 'stop-color', 'red'],
      ['stop-opacity', 'stop-opacity', '1'],
      ['stroke', 'stroke', 'url(#a)'],
      ['stroke-dasharray', 'stroke-dasharray', '1'],
      ['stroke-dashoffset', 'stroke-dashoffset', '1'],
      ['stroke-linecap', 'stroke-linecap', 'round'],
      ['stroke-linejoin', 'stroke-linejoin', 'round'],
      ['stroke-miterlimit', 'stroke-miterlimit', '1'],
      ['stroke-opacity', 'stroke-opacity', '1'],
      ['stroke-width', 'stroke-width', '1'],
      ['transform', 'transform', 'v'],
      ['version', 'version', '1.1'],
      ['viewBox', 'viewBox', '0 0 1 1'],
      ['width', 'width', '1'],
      ['x', 'x', '1'],
      ['x1', 'x1', '1'],
      ['x2', 'x2', '1'],
      ['xmlns', 'xmlns', 'v'],
      ['xmlns:xlink', 'xmlns:xlink', 'v'],
      ['y', 'y', '1'],
      ['y1', 'y1', '1'],
      ['y2', 'y2', '1'],
    ];
    const input = attributes.map(([name, , value]) => `${name}="${value}"`).join(' ');
    const expected = attributes.map(([, name, value]) => `${name}="${value}"`).join(' ');

    expect(sanitizeRect(input)).toBe(`<svg ${SVG_NS}><rect ${expected}/></svg>`);
  });

  test('lowercases attribute names before matching the allowlist', () => {
    expect(sanitizeRect('WIDTH="1" Stroke-Width="2" VIEWBOX="0 0 1 1" Version="1.1"')).toBe(
      `<svg ${SVG_NS}><rect width="1" stroke-width="2" viewBox="0 0 1 1" version="1.1"/></svg>`,
    );
  });

  test('drops attributes outside the allowlist and event handlers', () => {
    expect(
      sanitizeRect('style="fill:red" onload="x()" onerror="x()" data-x="1" xlink:href="#a"'),
    ).toBe(STRIPPED_RECT);
  });

  test('keeps the surviving attributes when others are dropped', () => {
    expect(sanitizeRect('width="1" onclick="x()" height="2"')).toBe(
      `<svg ${SVG_NS}><rect width="1" height="2"/></svg>`,
    );
  });

  test('drops the attribute map entirely when nothing survives', () => {
    expect(sanitize(`<svg onclick="x()"><rect style="x"/></svg>`)).toBe('<svg><rect/></svg>');
  });
});

describe('icons/svg protocol detection', () => {
  const strippedValues: Array<[label: string, value: string]> = [
    ['plain javascript', 'javascript:alert(1)'],
    ['upper case javascript', 'JAVASCRIPT:alert(1)'],
    ['plain data', 'data:text/html,x'],
    ['plain vbscript', 'vbscript:x'],
    ['decimal reference', '&amp;#106;avascript:alert(1)'],
    ['decimal reference without semicolon', '&amp;#106avascript:alert(1)'],
    ['hex reference', '&amp;#x6a;avascript:alert(1)'],
    ['upper case hex reference', '&amp;#X6A;avascript:alert(1)'],
    ['hex reference without semicolon', 'j&amp;#x61vascript:alert(1)'],
    ['encoded data', '&amp;#100;ata:text/html,x'],
    ['encoded vbscript', '&amp;#118;bscript:x'],
    ['colon entity', 'javascript&amp;colon;alert(1)'],
    ['upper case colon entity', 'javascript&amp;COLON;alert(1)'],
    ['tab entity', 'java&amp;tab;script:alert(1)'],
    ['newline entity', 'java&amp;newline;script:alert(1)'],
    ['encoded ampersand', 'java&amp;amp;#115;cript:alert(1)'],
    ['triple encoded', '&amp;amp;amp;#106;avascript:alert(1)'],
    ['literal space', 'java script:alert(1)'],
    ['encoded space', 'java&amp;#x20;script:alert(1)'],
    ['encoded tab', 'java&amp;#9;script:alert(1)'],
    ['encoded control character', 'java&amp;#x1;script:alert(1)'],
    ['code point past the unicode range', 'java&amp;#x110000;script:alert(1)'],
    ['decimal code point past the unicode range', 'java&amp;#1114112;script:alert(1)'],
    ['hex code point too large to be finite', `java&amp;#x${'f'.repeat(400)};script:alert(1)`],
    ['decimal code point too large to be finite', `java&amp;#${'9'.repeat(400)};script:alert(1)`],
  ];

  test.each(strippedValues)('strips a class value with %s', (_label, value) => {
    expect(sanitizeRect(`class="${value}"`)).toBe(STRIPPED_RECT);
  });

  test.each([
    ['hex', 'java&amp;#x10FFFF;script:alert(1)'],
    ['decimal', 'java&amp;#1114111;script:alert(1)'],
  ])('keeps the highest valid %s code point as an ordinary character', (_label, value) => {
    expect(sanitizeRect(`class="${value}"`)).toBe(`<svg ${SVG_NS}><rect class="${value}"/></svg>`);
  });

  test('keeps a value whose characters above the space are not a protocol', () => {
    expect(sanitizeRect('class="java!script:alert(1)"')).toBe(
      `<svg ${SVG_NS}><rect class="java!script:alert(1)"/></svg>`,
    );
  });

  test('keeps a value that mentions a protocol without a colon', () => {
    expect(sanitizeRect('class="javascript data vbscript"')).toBe(
      `<svg ${SVG_NS}><rect class="javascript data vbscript"/></svg>`,
    );
  });
});

describe('icons/svg url references', () => {
  test.each([
    ['fill', 'url(&apos;#a&apos;)'],
    ['fill', 'url(&quot;#a&quot;)'],
    ['fill', 'url(&apos;  #a&apos;)'],
    ['fill', 'url(  #a  )'],
    ['fill', 'url(#a) url(#b)'],
    ['fill', 'url(&amp;quot;#a&amp;quot;)'],
    ['fill', 'url(&amp;apos;#a&amp;apos;)'],
    ['color', 'url(&apos;#a&apos;)'],
    ['color', 'url(&quot;#a&quot;)'],
    ['color', 'url(&apos; #a&apos;)'],
  ])('keeps %s="%s" because every reference is local', (name, value) => {
    expect(sanitizeRect(`${name}="${value}"`)).toBe(
      `<svg ${SVG_NS}><rect ${name}="${value}"/></svg>`,
    );
  });

  test.each([
    ['fill', 'url(&apos;http://example.com/x&apos;)'],
    ['fill', 'url(&quot;http://example.com/x&quot;)'],
    ['fill', 'url(#a) url(http://example.com/x)'],
    ['fill', 'url(&amp;quot;&amp;quot;#a)'],
    ['fill', 'url(&amp;apos;&amp;apos;#a)'],
    ['fill', 'url(&amp;amp;#a)'],
    ['fill', 'url(&amp;lt;#a)'],
    ['fill', 'url(&amp;gt;#a)'],
    ['fill', 'url(&amp;#104;ttp://example.com/x)'],
    ['stroke', 'url(http://example.com/x)'],
    ['mask', 'url(http://example.com/x)'],
    ['clip-path', 'url(http://example.com/x)'],
    ['color', 'url(http://example.com/x)'],
    ['color', 'url(&apos;http://example.com/x&apos;)'],
    ['class', 'url(http://example.com/x)'],
    ['id', 'url(//example.com/x)'],
  ])('strips %s="%s" because a reference leaves the document', (name, value) => {
    expect(sanitizeRect(`${name}="${value}"`)).toBe(STRIPPED_RECT);
  });

  test.each([
    ['tab', '&amp;am&amp;tab;p;#92;'],
    ['newline', '&amp;am&amp;newline;p;#92;'],
  ])(
    'does not glue an entity back together across a decoded %s and then treat it as an escape',
    (_label, value) => {
      expect(sanitizeRect(`class="${value}"`)).toBe(
        `<svg ${SVG_NS}><rect class="${value}"/></svg>`,
      );
    },
  );

  test('judges a url reference whose whitespace sits after a leading control character', () => {
    expect(sanitizeRect('fill="url(&amp;#1;#a x)"')).toBe(STRIPPED_RECT);
    expect(sanitizeRect('fill="url(&amp;#1;#a&amp;#9;x)"')).toBe(STRIPPED_RECT);
    expect(sanitizeRect('fill="url(&apos;&amp;#1;#a x&apos;)"')).toBe(STRIPPED_RECT);
  });

  test('keeps an ordinary value without a url reference', () => {
    expect(sanitizeRect('color="red" class="plain"')).toBe(
      `<svg ${SVG_NS}><rect color="red" class="plain"/></svg>`,
    );
  });

  test('requires href to be a fragment reference', () => {
    expect(sanitizeRect('href="#a"')).toBe(`<svg ${SVG_NS}><rect href="#a"/></svg>`);
    expect(sanitizeRect('href="a.svg#a"')).toBe(STRIPPED_RECT);
    expect(sanitizeRect('href="/a.svg"')).toBe(STRIPPED_RECT);
    expect(sanitizeRect('href=" #a"')).toBe(STRIPPED_RECT);
    expect(sanitizeRect('href=""')).toBe(STRIPPED_RECT);
  });
});

describe('icons/svg text and parser options', () => {
  test('keeps title and desc text exactly, including whitespace-only text', () => {
    expect(
      sanitize(`<svg ${SVG_NS}><title>  spaced  </title><desc>   </desc><title>   </title></svg>`),
    ).toBe(`<svg ${SVG_NS}><title>  spaced  </title><desc>   </desc><title>   </title></svg>`);
  });

  test('keeps numeric looking text as text', () => {
    expect(sanitize(`<svg ${SVG_NS}><title>123</title><desc>true</desc></svg>`)).toBe(
      `<svg ${SVG_NS}><title>123</title><desc>true</desc></svg>`,
    );
  });

  test('keeps numeric looking attribute values as text', () => {
    expect(sanitizeRect('width="007" height="1e3" x="0x10"')).toBe(
      `<svg ${SVG_NS}><rect width="007" height="1e3" x="0x10"/></svg>`,
    );
  });

  test('keeps non-blank text outside title and desc and drops blank text', () => {
    expect(sanitize(`<svg ${SVG_NS}><g> <rect/>\n\t</g><g>hi</g><g> hi </g></svg>`)).toBe(
      `<svg ${SVG_NS}><g><rect/></g><g>hi</g><g> hi </g></svg>`,
    );
  });

  test('drops comments, processing instructions and the xml declaration', () => {
    expect(sanitize(`<?xml version="1.0"?><svg ${SVG_NS}><!-- c --><?pi x?><rect/></svg>`)).toBe(
      `<svg ${SVG_NS}><rect/></svg>`,
    );
  });

  test('drops an xml-stylesheet processing instruction so no external stylesheet survives', () => {
    const output = sanitize(
      `<?xml version="1.0" encoding="UTF-8"?><?xml-stylesheet href="http://evil.example/x.css" type="text/css"?><svg ${SVG_NS}><?xml-stylesheet href="http://evil.example/y.css"?><?g x?><rect/></svg>`,
    );

    expect(output).toBe(`<svg ${SVG_NS}><rect/></svg>`);
    expect(output).not.toContain('evil.example');
    expect(output).not.toContain('<?');
  });

  test('drops comments and the markup written inside them', () => {
    const output = sanitize(
      `<svg ${SVG_NS}><!-- <script>alert(1)</script> --><title>a<!-- <rect onload="x"/> -->b</title><rect/><!----></svg>`,
    );

    expect(output).toBe(`<svg ${SVG_NS}><title>ab</title><rect/></svg>`);
    expect(output).not.toContain('<!--');
    expect(output).not.toContain('script');
    expect(output).not.toContain('onload');
  });

  test('builds compact output without indentation', () => {
    expect(sanitize(`<svg ${SVG_NS}><g><rect/><g><circle/></g></g></svg>`)).toBe(
      `<svg ${SVG_NS}><g><rect/><g><circle/></g></g></svg>`,
    );
  });

  test('writes empty elements as self-closing tags', () => {
    expect(sanitize(`<svg ${SVG_NS}><g></g></svg>`)).toBe(`<svg ${SVG_NS}><g/></svg>`);
  });

  test('keeps byte order marks inside text and drops only a leading one', () => {
    const bom = String.fromCodePoint(0xfeff);

    expect(sanitize(`${bom}<svg ${SVG_NS}><title>a${bom}b</title></svg>`)).toBe(
      `<svg ${SVG_NS}><title>a${bom}b</title></svg>`,
    );
    expect(sanitize(`<svg ${SVG_NS}><title>a${bom}b${bom}c</title></svg>`)).toBe(
      `<svg ${SVG_NS}><title>a${bom}b${bom}c</title></svg>`,
    );
  });

  test('trims whitespace around the document so a leading declaration still validates', () => {
    expect(sanitize(`\n  <?xml version="1.0"?><svg ${SVG_NS}/>\n  `)).toBe(`<svg ${SVG_NS}/>`);
  });

  test('rejects boolean attributes', () => {
    expect(() => sanitize(`<svg ${SVG_NS}><rect hidden/></svg>`)).toThrow(
      'Invalid icon payload: expected valid svg xml',
    );
  });

  test.each([
    ['a bare event handler on the root', `<svg ${SVG_NS} onload><rect/></svg>`],
    ['a bare event handler on a child', `<svg ${SVG_NS}><rect onclick/></svg>`],
    ['a bare attribute next to a valued one', `<svg ${SVG_NS}><rect fill="red" hidden/></svg>`],
    [
      'a bare attribute on an element that has children',
      `<svg ${SVG_NS}><g hidden><rect/></g></svg>`,
    ],
  ])('rejects %s before the parser can read it as an attribute', (_label, svg) => {
    expect(() => sanitize(svg)).toThrow('Invalid icon payload: expected valid svg xml');
  });

  test('rejects a doctype in any case', () => {
    expect(() => sanitize(`<!DocType svg><svg ${SVG_NS}/>`)).toThrow(
      'Invalid icon payload: svg doctype is not supported',
    );
  });

  test('rejects a document with more than one root element', () => {
    expect(() => sanitize(`<svg ${SVG_NS}/><svg ${SVG_NS}/>`)).toThrow(
      'Invalid icon payload: expected svg bytes',
    );
  });

  test('rejects a root that is not svg', () => {
    expect(() => sanitize('<g><rect/></g>')).toThrow('Invalid icon payload: expected svg bytes');
  });
});

describe('icons/svg defensive guards around unexpected parser output', () => {
  function sanitizeParsed(parsed: unknown) {
    parseState.override = parsed;
    return sanitize(`<svg ${SVG_NS}/>`);
  }

  test('rejects parser output that is not an array', () => {
    expect(() => sanitizeParsed({})).toThrow('Invalid icon payload: expected svg bytes');
  });

  test('skips nodes that are not plain objects', () => {
    expect(
      sanitizeParsed([null, 'text', 5, ['svg'], { svg: [null, 'x', ['rect'], { rect: [] }] }]),
    ).toBe('<svg><rect/></svg>');
  });

  test('skips nodes that carry only attributes', () => {
    expect(
      sanitizeParsed([{ ':@': { '@_width': '1' } }, { svg: [{ ':@': { '@_width': '1' } }] }]),
    ).toBe('<svg/>');
  });

  test('reads the element name from the first key that is not the attribute key', () => {
    expect(sanitizeParsed([{ ':@': { '@_width': '1' }, svg: [] }])).toBe('<svg width="1"/>');
  });

  test('drops text nodes whose value is not a string', () => {
    expect(sanitizeParsed([{ svg: [{ '#text': 5 }, { title: [{ '#text': 7 }] }] }])).toBe(
      '<svg><title/></svg>',
    );
  });

  test('treats an element whose children are not an array as empty', () => {
    expect(sanitizeParsed([{ svg: [{ rect: 'oops' }] }])).toBe('<svg><rect/></svg>');
  });

  test('ignores attribute keys that lack the parser prefix', () => {
    expect(sanitizeParsed([{ svg: [], ':@': { xxwidth: '1', height: '2', '@_x': '3' } }])).toBe(
      '<svg x="3"/>',
    );
  });

  test('drops attribute values that are not strings', () => {
    expect(sanitizeParsed([{ svg: [], ':@': { '@_width': 5, '@_x': '3' } }])).toBe('<svg x="3"/>');
  });

  test.each([
    ['null', null],
    ['an array', ['@_width']],
    ['a string', '@_width'],
  ])('ignores an attribute map that is %s', (_label, attributes) => {
    expect(sanitizeParsed([{ svg: [], ':@': attributes }])).toBe('<svg/>');
  });
});
