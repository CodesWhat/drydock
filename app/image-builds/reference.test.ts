import {
  canonicalName,
  formatReference,
  parseAuthority,
  parseReference,
  sameRepository,
} from './reference.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('registry authority', () => {
  test.each([
    ['ghcr.io', 'ghcr.io'],
    ['Registry.Example.COM:5000', 'registry.example.com:5000'],
    ['127.0.0.1:20001', '127.0.0.1:20001'],
    ['[::1]:5000', '[::1]:5000'],
    ['localhost', 'localhost'],
  ])('accepts %s', (value, expected) => {
    expect(parseAuthority(value)).toBe(expected);
  });

  test.each([
    '',
    'https://ghcr.io',
    'ghcr.io/owner',
    'user@ghcr.io',
    'ghcr.io:',
    'ghcr.io:0',
    'ghcr.io:65536',
    'ghcr.io ',
    'ghcr.io.',
    '-ghcr.io',
    'ghcr.io?x',
    'ghcr.io#x',
    'ghcr.io:443:1',
  ])('refuses %j', (value) => {
    expect(parseAuthority(value)).toBeUndefined();
  });
});

describe('image reference spelling', () => {
  test('reads every Docker Hub spelling the same way', () => {
    for (const value of [
      'nginx',
      'library/nginx:latest',
      'docker.io/nginx',
      'index.docker.io/library/nginx:latest',
      'registry-1.docker.io/library/nginx',
    ]) {
      expect(canonicalName(value)).toBe('docker.io/library/nginx:latest');
    }
  });

  test('keeps the host, tag and digest of other references', () => {
    expect(parseReference('Reg.example:5000/a/b:1')).toEqual({
      domain: 'reg.example:5000',
      repository: 'a/b',
      tag: '1',
    });
    expect(parseReference(`ghcr.io/a/b@${DIGEST}`)).toEqual({
      domain: 'ghcr.io',
      repository: 'a/b',
      digest: DIGEST,
    });
    expect(formatReference({ domain: 'ghcr.io', repository: 'a', tag: '1', digest: DIGEST })).toBe(
      `ghcr.io/a:1@${DIGEST}`,
    );
    expect(formatReference({ domain: 'ghcr.io', repository: 'a' })).toBe('ghcr.io/a');
  });

  test('answers undefined for a reference it cannot parse', () => {
    expect(parseReference('UPPER')).toBeUndefined();
    expect(canonicalName('a b')).toBeUndefined();
  });

  test('compares repositories whatever the tag', () => {
    expect(sameRepository('alpine:3.24', 'docker.io/library/alpine@' + DIGEST)).toBe(true);
    expect(sameRepository('alpine', 'ghcr.io/library/alpine')).toBe(false);
    expect(sameRepository('alpine', 'library/busybox')).toBe(false);
    expect(sameRepository('UPPER', 'UPPER')).toBe(false);
    expect(sameRepository('alpine', 'UPPER')).toBe(false);
  });
});
