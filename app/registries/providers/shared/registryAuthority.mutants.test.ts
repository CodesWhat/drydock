import { getRegistryAuthority } from './registryAuthority.js';

describe('getRegistryAuthority mutants', () => {
  describe('scheme handling', () => {
    test.each([
      ['https://Reg.Example.com', 'reg.example.com'],
      ['HTTPS://Reg.Example.com', 'reg.example.com'],
      ['http://Reg.Example.com', 'reg.example.com'],
      ['HTTP://Reg.Example.com:5000', 'reg.example.com:5000'],
      ['Reg.Example.com', 'reg.example.com'],
      ['Reg.Example.com:5000', 'reg.example.com:5000'],
    ])('canonicalises %s', (input, expected) => {
      expect(getRegistryAuthority(input)).toBe(expected);
    });

    test('a bare host with a default https port drops it', () => {
      expect(getRegistryAuthority('reg.example.com:443')).toBe('reg.example.com');
    });

    test('a scheme-looking string after the host is not mistaken for a scheme', () => {
      expect(getRegistryAuthority('reg.example.com:443/a/http://b')).toBe('reg.example.com');
      expect(getRegistryAuthority('reg.example.com:5000/a/https://b')).toBe('reg.example.com:5000');
    });
  });

  describe('default ports', () => {
    test('drops 80 on http and 443 on https', () => {
      expect(getRegistryAuthority('http://reg.example.com:80')).toBe('reg.example.com');
      expect(getRegistryAuthority('https://reg.example.com:443')).toBe('reg.example.com');
      expect(getRegistryAuthority('https://reg.example.com')).toBe('reg.example.com');
    });

    test('keeps a default port of the other scheme', () => {
      expect(getRegistryAuthority('http://reg.example.com:443')).toBe('reg.example.com:443');
      expect(getRegistryAuthority('https://reg.example.com:80')).toBe('reg.example.com:80');
    });

    test('keeps a non-default port', () => {
      expect(getRegistryAuthority('https://reg.example.com:8443/v2/')).toBe('reg.example.com:8443');
    });
  });

  describe('which host is authoritative', () => {
    test('drops path, query and fragment', () => {
      expect(getRegistryAuthority('https://reg.example.com/v2/team/app?x=1#frag')).toBe(
        'reg.example.com',
      );
    });

    test('the host after userinfo is the authority, not the credential-looking prefix', () => {
      expect(getRegistryAuthority('https://reg.example.com:secret@evil.example/v2')).toBe(
        'evil.example',
      );
      expect(getRegistryAuthority('https://reg.example.com@evil.example:5000')).toBe(
        'evil.example:5000',
      );
    });

    test('a lookalike suffix or prefix host is a different authority', () => {
      expect(getRegistryAuthority('reg.example.com.evil.example')).not.toBe('reg.example.com');
      expect(getRegistryAuthority('evilreg.example.com')).not.toBe('reg.example.com');
    });

    test('keeps the brackets and port of an IPv6 host', () => {
      expect(getRegistryAuthority('https://[::1]:5000/v2')).toBe('[::1]:5000');
    });
  });

  describe('values the URL parser rejects', () => {
    test('falls back to the lowercased text before the first slash, scheme stripped', () => {
      expect(getRegistryAuthority('HTTP://[Bad/path')).toBe('[bad');
      expect(getRegistryAuthority('HTTPS://[Bad/path')).toBe('[bad');
      expect(getRegistryAuthority('https://[Bad/path')).toBe('[bad');
      expect(getRegistryAuthority('http://[Bad')).toBe('[bad');
    });

    test('only a leading scheme is stripped in the fallback', () => {
      expect(getRegistryAuthority('x[Http://Y')).toBe('x[http:');
    });

    test('an out-of-range port keeps the text as given, lowercased', () => {
      expect(getRegistryAuthority('Reg.Example.com:99999/v2')).toBe('reg.example.com:99999');
    });

    test('an empty value yields an empty authority', () => {
      expect(getRegistryAuthority('')).toBe('');
    });
  });
});
