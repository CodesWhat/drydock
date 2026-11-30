import { describe, expect, test } from 'vitest';
import parse from './parse-image-name.js';

const SHA256 = `sha256:${'a'.repeat(64)}`;

describe('parse image name', () => {
  describe('valid references', () => {
    test.each([
      ['alpine', { path: 'alpine' }],
      [
        'alpine@sha256:aaaaf56b44807c64d294e6c8059b479f35350b454492398225034174808d1726',
        {
          path: 'alpine',
          digest: 'sha256:aaaaf56b44807c64d294e6c8059b479f35350b454492398225034174808d1726',
        },
      ],
      ['registry:2', { path: 'registry', tag: '2' }],
      ['jpetazzo/pxe', { path: 'jpetazzo/pxe' }],
      ['jpetazzo/pxe:latest', { path: 'jpetazzo/pxe', tag: 'latest' }],
      ['quay.io/signalfuse/zookeeper', { domain: 'quay.io', path: 'signalfuse/zookeeper' }],
      [
        'index.docker.io/library/ubuntu:latest',
        { domain: 'index.docker.io', path: 'library/ubuntu', tag: 'latest' },
      ],
      [
        'internal.mycorp.com:5000/revealjs',
        { domain: 'internal.mycorp.com:5000', path: 'revealjs' },
      ],
      [
        'internal.mycorp.com:5000/revealjs:3.4.5-3',
        { domain: 'internal.mycorp.com:5000', path: 'revealjs', tag: '3.4.5-3' },
      ],
      [
        'localhost:5000/mart/mass:latest',
        { domain: 'localhost:5000', path: 'mart/mass', tag: 'latest' },
      ],
      ['localhost:5000/mass', { domain: 'localhost:5000', path: 'mass' }],
      ['localhost/foo', { domain: 'localhost', path: 'foo' }],
      ['1.2.3.4:5000/a', { domain: '1.2.3.4:5000', path: 'a' }],
      ['ghcr.io/user/image:v1.0.0', { domain: 'ghcr.io', path: 'user/image', tag: 'v1.0.0' }],
      [
        `ghcr.io/user/image:v1@${SHA256}`,
        { domain: 'ghcr.io', path: 'user/image', tag: 'v1', digest: SHA256 },
      ],
      ['a__b/c--d/e.f_g', { path: 'a__b/c--d/e.f_g' }],
    ])('parses %s', (input, expected) => {
      expect(parse(input)).toEqual(expected);
    });

    test('treats a port-like suffix on a bare name as a tag', () => {
      expect(parse('registry:5000')).toEqual({ path: 'registry', tag: '5000' });
    });

    test('keeps a first segment that is not a hostname in the path', () => {
      expect(parse('Foo/bar')).toEqual({ path: 'Foo/bar' });
      expect(parse('org/team/app:1')).toEqual({ path: 'org/team/app', tag: '1' });
    });

    test('accepts the longest tag and name', () => {
      expect(parse(`a:${'b'.repeat(128)}`)).toEqual({ path: 'a', tag: 'b'.repeat(128) });
      expect(parse('a'.repeat(255))).toEqual({ path: 'a'.repeat(255) });
    });

    test.each([
      ['sha256', 64],
      ['sha384', 96],
      ['sha512', 128],
    ])('accepts a %s digest of the right length', (algorithm, length) => {
      const digest = `${algorithm}:${'0123456789abcdef'.repeat(8).slice(0, length)}`;
      expect(parse(`a@${digest}`)).toEqual({ path: 'a', digest });
    });
  });

  describe('invalid references return an empty object', () => {
    test.each([
      '',
      ' ',
      'a b',
      'a\n',
      '\na',
      'é/a',
      'a/é',
      ':a',
      'a:',
      '/a',
      'a/',
      'a//b',
      'a@b',
      'a:b:c',
      '-a',
      'a-',
      'a:-b',
      'a:.b',
      'ABC',
      'abc/DEF',
      'Foo.Io/x/Y',
      'a___b',
      '[::1]:5000/a',
      'a:5000/',
    ])('rejects %j', (input) => {
      expect(parse(input)).toEqual({});
    });

    test('rejects a name over 255 characters', () => {
      expect(parse('a'.repeat(256))).toEqual({});
      expect(parse(`x.io/${'a'.repeat(251)}`)).toEqual({});
    });

    test('rejects a tag over 128 characters', () => {
      expect(parse(`a:${'b'.repeat(129)}`)).toEqual({});
    });

    test.each([
      ['uppercase hex', `a@sha256:${'A'.repeat(64)}`],
      ['a short sha256', `a@sha256:${'a'.repeat(63)}`],
      ['a long sha256', `a@sha256:${'a'.repeat(65)}`],
      ['a sha384 of sha256 length', `a@sha384:${'a'.repeat(64)}`],
      ['an unsupported algorithm', `a@sha1:${'a'.repeat(40)}`],
      ['an uppercase algorithm', `a@SHA256:${'a'.repeat(64)}`],
      ['a digest below 32 hex characters', `a@sha256:${'a'.repeat(31)}`],
      ['trailing characters after the digest', `a@sha256:${'a'.repeat(64)}x`],
    ])('rejects %s', (_label, input) => {
      expect(parse(input)).toEqual({});
    });
  });

  test('does not backtrack catastrophically on a long near-miss', () => {
    const started = Date.now();
    expect(parse(`${'a-'.repeat(2000)}!`)).toEqual({});
    expect(parse(`${'a'.repeat(5000)}!`)).toEqual({});
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('throws a TypeError for a non-string reference', () => {
    expect(() => parse(undefined as unknown as string)).toThrow(TypeError);
    expect(() => parse(null as unknown as string)).toThrow(TypeError);
    expect(() => parse(5 as unknown as string)).toThrow(TypeError);
  });
});
