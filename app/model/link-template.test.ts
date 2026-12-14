import {
  isHttpLinkTemplate,
  leadingNumericComponents,
  preserveComponent,
  renderLinkTemplate,
  toHttpLink,
} from './link-template.js';

const variables = {
  original: 'v2024.03.07',
  major: '2024',
  minor: '03',
  patch: '07',
  prerelease: '',
  word: 'alpine',
};

describe('renderLinkTemplate', () => {
  test('substitutes known keys', () => {
    expect(renderLinkTemplate('https://x.test/${major}.${minor}.${patch}', variables)).toBe(
      'https://x.test/2024.03.07',
    );
  });

  test('keeps the zeros of a component as supplied', () => {
    expect(renderLinkTemplate('${minor}-${patch}', variables)).toBe('03-07');
  });

  test('pads an all-digit value to the requested width', () => {
    expect(renderLinkTemplate('${major:6}/${minor:3}/${patch:2}', variables)).toBe('002024/003/07');
  });

  test('pads a value that has no zeros of its own', () => {
    expect(renderLinkTemplate('${n:2}', { n: '4' })).toBe('04');
  });

  test('never truncates a value wider than the width', () => {
    expect(renderLinkTemplate('${major:2}', variables)).toBe('2024');
  });

  test('leaves a non-numeric or empty value unpadded', () => {
    expect(renderLinkTemplate('[${word:9}][${prerelease:4}][${original:20}]', variables)).toBe(
      '[alpine][][v2024.03.07]',
    );
  });

  test('renders an unknown key as empty, with or without a width', () => {
    expect(renderLinkTemplate('a${nope}b${nope:3}c', variables)).toBe('abc');
  });

  test('renders names that only exist on Object.prototype as empty', () => {
    expect(
      renderLinkTemplate(
        '[${constructor}][${toString}][${__proto__}][${hasOwnProperty}][${constructor:4}]',
        variables,
      ),
    ).toBe('[][][][][]');
  });

  test('leaves anything that is not the placeholder shape as literal text', () => {
    const hostile = [
      '${process.env}',
      '${process.env.HOME}',
      '${(() => 1)()}',
      '${constructor.constructor("return 1")()}',
      '${major:x}',
      '${major:123}',
      '${major:}',
      '${:2}',
      '${}',
      '$major',
      '{major}',
      '${major',
    ];
    for (const text of hostile) {
      expect(renderLinkTemplate(text, variables)).toBe(text);
    }
  });

  test('does not re-scan substituted values', () => {
    expect(renderLinkTemplate('${a}', { a: '${b}', b: 'x' })).toBe('${b}');
  });

  test('does not evaluate code carried in a variable value', () => {
    expect(renderLinkTemplate('${a}', { a: '${process.env}' })).toBe('${process.env}');
  });
});

describe('isHttpLinkTemplate', () => {
  test.each(['http://x.test', 'https://x.test/${major}', 'HTTPS://x.test'])('accepts %s', (v) => {
    expect(isHttpLinkTemplate(v)).toBe(true);
  });

  test.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://x.test',
    '//x.test',
    '${original}://x.test',
    'x.test',
    '',
  ])('rejects %s', (v) => {
    expect(isHttpLinkTemplate(v)).toBe(false);
  });
});

describe('toHttpLink', () => {
  test('returns an http or https url as given', () => {
    expect(toHttpLink('https://x.test/a?b=c')).toBe('https://x.test/a?b=c');
    expect(toHttpLink('http://x.test')).toBe('http://x.test');
  });

  test.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://x.test/file',
    'https://',
    'not a url',
    'https://x.test/a b',
    'https://x.test/a\nb',
    'https://x.test/a\u0000b',
    '',
  ])('refuses %j', (v) => {
    expect(toHttpLink(v)).toBeUndefined();
  });
});

describe('leadingNumericComponents', () => {
  test('returns the first three numeric components as written', () => {
    expect(leadingNumericComponents('2024.03.07')).toEqual(['2024', '03', '07']);
    expect(leadingNumericComponents('v1.02.3-rc.1')).toEqual(['1', '02', '3']);
  });

  test('returns undefined for components that are not there', () => {
    expect(leadingNumericComponents('release-4')).toEqual(['4', undefined, undefined]);
    expect(leadingNumericComponents('7.8')).toEqual(['7', '8', undefined]);
  });

  test('returns nothing when the tag has no digits', () => {
    expect(leadingNumericComponents('latest')).toEqual([]);
  });
});

describe('preserveComponent', () => {
  test('keeps the written form when it is the parsed number', () => {
    expect(preserveComponent('007', 7)).toBe('007');
    expect(preserveComponent('0', 0)).toBe('0');
  });

  test('falls back to the parsed number on a mismatch or a missing component', () => {
    expect(preserveComponent('9', 7)).toBe('7');
    expect(preserveComponent(undefined, 3)).toBe('3');
  });
});
