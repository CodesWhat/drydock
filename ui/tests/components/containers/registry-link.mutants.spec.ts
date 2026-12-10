import { registryHref, registryLookup } from '@/components/containers/registry-link';

describe('registry-link mutants', () => {
  describe('registryLookup name handling', () => {
    it('trims a registry name and returns it', () => {
      expect(registryLookup('dockerhub', '  my-reg  ', 'https://x.example')).toBe('my-reg');
    });

    it('treats a custom name case-insensitively and falls through', () => {
      expect(registryLookup('dockerhub', 'Custom')).toBe('hub');
      expect(registryLookup('ghcr', 'CUSTOM')).toBe('ghcr');
      expect(registryLookup('custom', 'custom', 'https://reg.example.com')).toBe('reg.example.com');
      expect(registryLookup('custom', ' CuStOm ', 'reg.example.com')).toBe('reg.example.com');
    });

    it('does not treat a blank name as a name', () => {
      expect(registryLookup('dockerhub', '   ')).toBe('hub');
      expect(registryLookup('custom', '', 'https://r.example.com')).toBe('r.example.com');
    });

    it('prefers the name over the kind and url', () => {
      expect(registryLookup('ghcr', 'Mine', 'https://other.example')).toBe('Mine');
    });

    it('maps known kinds', () => {
      expect(registryLookup('dockerhub')).toBe('hub');
      expect(registryLookup('ghcr')).toBe('ghcr');
    });
  });

  describe('registryHost derivation', () => {
    it('returns empty for missing or blank urls', () => {
      expect(registryLookup('custom', undefined, undefined)).toBe('');
      expect(registryLookup('custom', undefined, '')).toBe('');
      expect(registryLookup('custom', undefined, '   ')).toBe('');
    });

    it('trims the url and keeps host with port', () => {
      expect(registryLookup('custom', undefined, '  https://reg.example.com:5000/v2/  ')).toBe(
        'reg.example.com:5000',
      );
      expect(registryLookup('custom', undefined, '  reg.example.com:5000  ')).toBe(
        'reg.example.com:5000',
      );
    });

    it('adds https to a scheme-less value and keeps an existing scheme', () => {
      expect(registryLookup('custom', undefined, 'reg.example.com/path')).toBe('reg.example.com');
      expect(registryLookup('custom', undefined, 'http://reg.example.com/path')).toBe(
        'reg.example.com',
      );
      expect(registryLookup('custom', undefined, 'HTTPS://Reg.Example.com')).toBe(
        'reg.example.com',
      );
      expect(registryLookup('custom', undefined, 'git+ssh://reg.example.com/x')).toBe(
        'reg.example.com',
      );
      expect(registryLookup('custom', undefined, 'a1.b-c://reg.example.com')).toBe(
        'reg.example.com',
      );
    });

    it('recognises a scheme only at the start of the value', () => {
      // A scheme-like run in the middle must not count as a leading scheme.
      expect(
        registryLookup('custom', undefined, 'reg.example.com/redirect/http://evil.example'),
      ).toBe('reg.example.com');
    });

    it('returns empty for unparseable urls', () => {
      expect(registryLookup('custom', undefined, 'http://')).toBe('');
      expect(registryLookup('custom', undefined, 'https://exa mple.com')).toBe('');
    });
  });

  describe('never yields an unexpected host or a javascript: target', () => {
    it.each([
      'javascript:alert(1)',
      'JavaScript:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
    ])('does not echo %j', (value) => {
      const lookup = registryLookup('custom', undefined, value);
      expect(lookup.toLowerCase()).not.toContain('javascript');
      expect(lookup).not.toContain('<');
      expect(lookup).not.toContain('(');
    });

    it('keeps userinfo and path out of the lookup', () => {
      expect(registryLookup('custom', undefined, 'https://user:pw@reg.example.com/x?y=1#z')).toBe(
        'reg.example.com',
      );
    });

    it('resolves a backslash-confused authority to the host the parser actually uses', () => {
      expect(registryLookup('custom', undefined, 'https://reg.example.com\\@evil.example')).toBe(
        'reg.example.com',
      );
    });

    it('registryHref always stays on the internal registries route', () => {
      const href = registryHref('javascript:alert(1)');
      expect(href.startsWith('/registries?')).toBe(true);
      expect(href.toLowerCase().startsWith('javascript')).toBe(false);
      expect(new URL(href, 'http://localhost').origin).toBe('http://localhost');
    });
  });

  describe('registryHref', () => {
    it('encodes the lookup as the q parameter', () => {
      expect(registryHref('hub')).toBe('/registries?q=hub');
      expect(registryHref('a b&c=d')).toBe('/registries?q=a+b%26c%3Dd');
      expect(registryHref('reg.example.com:5000')).toBe('/registries?q=reg.example.com%3A5000');
      expect(registryHref('')).toBe('/registries?q=');
    });
  });
});
