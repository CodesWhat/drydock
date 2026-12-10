import { getEffectiveDisplayIcon, normalizeIconPrefix } from '@/services/image-icon';

describe('image-icon mutant killers', () => {
  describe('normalizeIconPrefix', () => {
    it('trims surrounding whitespace before matching', () => {
      expect(normalizeIconPrefix('  sh:nginx  ')).toBe('sh-nginx');
      expect(normalizeIconPrefix('  fa-solid  ')).toBe('fa-solid');
    });

    it('only recognizes a prefix at the start', () => {
      expect(normalizeIconPrefix('xsh:foo')).toBe('xsh:foo');
    });

    it('does not match across a newline', () => {
      expect(normalizeIconPrefix('sh:foo\nbar')).toBe('sh:foo\nbar');
    });

    it('trims the slug', () => {
      expect(normalizeIconPrefix('sh:  foo  ')).toBe('sh-foo');
    });

    it('unwraps nested prefixes, lowercasing the provider', () => {
      expect(normalizeIconPrefix('SH:si:nextcloud')).toBe('sh-nextcloud');
      expect(normalizeIconPrefix('sh:si:hl:foo')).toBe('sh-foo');
    });

    it('keeps a nested prefix word that is not followed by a separator', () => {
      expect(normalizeIconPrefix('sh:sixfoo')).toBe('sh-sixfoo');
      expect(normalizeIconPrefix('sh:si:sixfoo')).toBe('sh-sixfoo');
    });

    it('only unwraps nested prefixes at the start of the slug', () => {
      expect(normalizeIconPrefix('sh:a-sh-foo')).toBe('sh-a-sh-foo');
      expect(normalizeIconPrefix('sh:si:a-sh-foo')).toBe('sh-a-sh-foo');
    });

    it('trims the slug of every unwrapped nested prefix', () => {
      expect(normalizeIconPrefix('sh:si: foo')).toBe('sh-foo');
      expect(normalizeIconPrefix('sh:si:hl: foo')).toBe('sh-foo');
    });

    it('unwraps a nested prefix with a one-character slug', () => {
      expect(normalizeIconPrefix('sh:si:x')).toBe('sh-x');
      expect(normalizeIconPrefix('sh:si:hl:x')).toBe('sh-x');
    });
  });

  describe('getEffectiveDisplayIcon image name resolution', () => {
    it('lowercases the image name before the lookup', () => {
      expect(getEffectiveDisplayIcon('mdi:docker', 'Postgres:16')).toBe('sh-postgresql');
    });

    it('trims whitespace around the image name', () => {
      expect(getEffectiveDisplayIcon('mdi:docker', '  nginx  ')).toBe('sh-nginx');
    });

    it('takes the last path segment even for a one-character org', () => {
      expect(getEffectiveDisplayIcon('mdi:docker', 'x/nginx')).toBe('sh-nginx');
    });

    it('strips registry namespaces and tags', () => {
      expect(getEffectiveDisplayIcon('mdi:docker', 'ghcr.io/linuxserver/nginx:latest')).toBe(
        'sh-nginx',
      );
    });
  });
});
