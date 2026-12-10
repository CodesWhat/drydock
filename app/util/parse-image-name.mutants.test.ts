import parse from './parse-image-name.js';

const hex = (char: string, count: number) => char.repeat(count);
const SHA256 = `sha256:${hex('a', 64)}`;
const SHA384 = `sha384:${hex('b', 96)}`;
const SHA512 = `sha512:${hex('c', 128)}`;

describe('parse-image-name mutants', () => {
  describe('input type', () => {
    test.each([undefined, null, 42, {}, ['alpine']])('throws a TypeError for %s', (value) => {
      expect(() => parse(value as unknown as string)).toThrow(TypeError);
      expect(() => parse(value as unknown as string)).toThrow('image reference must be a string');
    });

    test('an empty string is an invalid reference, not an error', () => {
      expect(parse('')).toStrictEqual({});
    });
  });

  describe('domain versus namespace', () => {
    test.each([
      ['myhost:5000/img', { domain: 'myhost:5000', path: 'img' }],
      ['myhost:5000/team/img', { domain: 'myhost:5000', path: 'team/img' }],
      ['localhost/img', { domain: 'localhost', path: 'img' }],
      ['localhost:5000/img', { domain: 'localhost:5000', path: 'img' }],
      ['localhost:1/img', { domain: 'localhost:1', path: 'img' }],
      ['reg.io/img', { domain: 'reg.io', path: 'img' }],
      ['REG.IO/img', { domain: 'REG.IO', path: 'img' }],
      ['a.b.c.d/img', { domain: 'a.b.c.d', path: 'img' }],
      ['10.0.0.1/img', { domain: '10.0.0.1', path: 'img' }],
    ])('%s has a registry domain', (input, expected) => {
      expect(parse(input)).toStrictEqual(expected);
    });

    test.each([
      ['mylocalhost/img', { path: 'mylocalhost/img' }],
      ['localhostx/img', { path: 'localhostx/img' }],
      ['xlocalhost/img', { path: 'xlocalhost/img' }],
      ['local/img', { path: 'local/img' }],
      ['team/img', { path: 'team/img' }],
      ['1234/img', { path: '1234/img' }],
      ['a-b/img', { path: 'a-b/img' }],
      ['localhost', { path: 'localhost' }],
      ['a.b', { path: 'a.b' }],
    ])('%s keeps its first segment in the path', (input, expected) => {
      expect(parse(input)).toStrictEqual(expected);
    });

    test('only the first segment can be a domain', () => {
      expect(parse('team/reg.io/img')).toStrictEqual({ path: 'team/reg.io/img' });
      expect(parse('reg.io/team/localhost:5000/img')).toStrictEqual({});
    });

    test('an organisation folded into the path keeps its tag and digest', () => {
      expect(parse(`team/img:1@${SHA256}`)).toStrictEqual({
        path: 'team/img',
        tag: '1',
        digest: SHA256,
      });
    });
  });

  describe('result shape', () => {
    test('sets only the parts present', () => {
      expect(parse('img')).toStrictEqual({ path: 'img' });
      expect(parse('reg.io/img')).toStrictEqual({ domain: 'reg.io', path: 'img' });
      expect(parse('img:1')).toStrictEqual({ path: 'img', tag: '1' });
      expect(parse(`img@${SHA256}`)).toStrictEqual({ path: 'img', digest: SHA256 });
      expect(parse(`reg.io:5000/a/b:1@${SHA256}`)).toStrictEqual({
        domain: 'reg.io:5000',
        path: 'a/b',
        tag: '1',
        digest: SHA256,
      });
    });

    test('a port on the domain is not mistaken for a tag', () => {
      expect(parse('reg.io:5000/img:5000')).toStrictEqual({
        domain: 'reg.io:5000',
        path: 'img',
        tag: '5000',
      });
    });
  });

  describe('digests', () => {
    test('accepts sha256, sha384 and sha512 of the right length', () => {
      expect(parse(`a@${SHA256}`).digest).toBe(SHA256);
      expect(parse(`a@${SHA384}`).digest).toBe(SHA384);
      expect(parse(`a@${SHA512}`).digest).toBe(SHA512);
    });

    test.each([
      ['sha256 one short', `sha256:${hex('a', 63)}`],
      ['sha256 one long', `sha256:${hex('a', 65)}`],
      ['sha384 with sha256 length', `sha384:${hex('a', 64)}`],
      ['sha384 one short', `sha384:${hex('a', 95)}`],
      ['sha384 one long', `sha384:${hex('a', 97)}`],
      ['sha512 with sha384 length', `sha512:${hex('a', 96)}`],
      ['sha512 one short', `sha512:${hex('a', 127)}`],
      ['sha512 one long', `sha512:${hex('a', 129)}`],
      ['an unknown algorithm', `sha1:${hex('a', 40)}`],
      ['an unknown long algorithm', `blake3:${hex('a', 64)}`],
      ['an algorithm with a suffix', `sha256x:${hex('a', 64)}`],
      ['an algorithm with a prefix', `xsha256:${hex('a', 64)}`],
      ['uppercase hex', `sha256:${hex('A', 64)}`],
      ['mixed-case hex', `sha256:${hex('a', 63)}A`],
      ['a too-short hex', 'sha256:abcd'],
    ])('rejects %s', (_label, digest) => {
      expect(parse(`a@${digest}`)).toStrictEqual({});
    });

    test('a digest-looking tag is a tag, a digest needs the at sign', () => {
      expect(parse(`a:${hex('a', 64)}`)).toStrictEqual({ path: 'a', tag: hex('a', 64) });
    });

    test('rejects a trailing @', () => {
      expect(parse('a@')).toStrictEqual({});
    });
  });

  describe('tags', () => {
    test('accepts word characters, dots and dashes, up to 128 characters', () => {
      expect(parse('a:_x')).toStrictEqual({ path: 'a', tag: '_x' });
      expect(parse('a:1.2.3-rc.1_b')).toStrictEqual({ path: 'a', tag: '1.2.3-rc.1_b' });
      expect(parse(`a:${'b'.repeat(128)}`).tag).toHaveLength(128);
      expect(parse(`a:${'b'.repeat(129)}`)).toStrictEqual({});
    });

    test.each([
      ['an empty tag', 'a:'],
      ['a leading dot', 'a:.x'],
      ['a leading dash', 'a:-x'],
      ['a second colon', 'a:b:c'],
      ['a slash', 'a:b/c'],
      ['a space', 'a:b c'],
    ])('rejects %s', (_label, input) => {
      expect(parse(input)).toStrictEqual({});
    });
  });

  describe('names', () => {
    test('accepts a name of exactly 255 characters including the domain, rejects 256', () => {
      const domain = 'reg.io/';
      const fit = `${domain}${'a'.repeat(255 - domain.length)}`;
      expect(fit).toHaveLength(255);
      expect(parse(fit)).toStrictEqual({ domain: 'reg.io', path: 'a'.repeat(248) });
      expect(parse(`${fit}a`)).toStrictEqual({});
    });

    test('the length cap applies to the name, not the tag or digest', () => {
      const name = 'a'.repeat(255);
      expect(parse(`${name}:1@${SHA256}`)).toStrictEqual({ path: name, tag: '1', digest: SHA256 });
      expect(parse(`${name}a:1@${SHA256}`)).toStrictEqual({});
    });

    test.each([
      ['a leading slash', '/a'],
      ['a trailing slash', 'a/'],
      ['a double slash', 'a//b'],
      ['a leading dash', '-a'],
      ['a trailing dash in a component', 'reg.io/a-'],
      ['a leading separator', 'reg.io/.a'],
      ['an uppercase path after a domain', 'reg.io/Img'],
      ['uppercase after a port', 'host:5000/Img'],
      ['a space', 'a b'],
      ['a domain ending with a dash', 'reg-.io/a'],
      ['a domain starting with a dash', '-reg.io/a'],
      ['a non-numeric port', 'reg.io:abc/a'],
      ['an empty port', 'reg.io:/a'],
      ['a scheme', 'https://reg.io/a'],
    ])('rejects %s', (_label, input) => {
      expect(parse(input)).toStrictEqual({});
    });
  });
});
