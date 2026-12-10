import {
  getBasePath,
  installBasePathFetch,
  resetBasePathFetchForTests,
  stripBasePath,
  withBasePath,
} from '@/utils/base-path';

function setBasePathMeta(content: string | null) {
  document.head.querySelectorAll('meta[name="dd-base-path"]').forEach((node) => node.remove());
  if (content === null) return;
  const meta = document.createElement('meta');
  meta.setAttribute('name', 'dd-base-path');
  meta.setAttribute('content', content);
  document.head.appendChild(meta);
}

describe('base-path mutants', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    setBasePathMeta(null);
    globalThis.fetch = originalFetch;
    resetBasePathFetchForTests();
  });

  describe('getBasePath normalization', () => {
    it.each([
      ['/drydock', '/drydock'],
      ['drydock', '/drydock'],
      ['/drydock/', '/drydock'],
      ['/drydock///', '/drydock'],
      ['///drydock', '/drydock'],
      ['//drydock//', '/drydock'],
      ['  /drydock/  ', '/drydock'],
      ['/apps/drydock', '/apps/drydock'],
      ['/apps/drydock/', '/apps/drydock'],
      ['/a/b/c//', '/a/b/c'],
      ['//a/b', '/a/b'],
    ])('normalizes %j to %j', (content, expected) => {
      setBasePathMeta(content);
      expect(getBasePath()).toBe(expected);
    });

    it.each(['', '   ', '/'])('treats %j as the root', (content) => {
      setBasePathMeta(content);
      expect(getBasePath()).toBe('');
    });

    it('returns empty when the meta tag has no content attribute', () => {
      setBasePathMeta(null);
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'dd-base-path');
      document.head.appendChild(meta);
      expect(getBasePath()).toBe('');
    });

    it('returns empty when there is no meta tag', () => {
      setBasePathMeta(null);
      expect(getBasePath()).toBe('');
    });
  });

  describe('withBasePath / stripBasePath with nested paths', () => {
    it('prefixes root-relative urls with a nested base path exactly once', () => {
      setBasePathMeta('/apps/drydock/');
      expect(withBasePath('/api/v1/x')).toBe('/apps/drydock/api/v1/x');
      expect(withBasePath('/apps/drydock/api/v1/x')).toBe('/apps/drydock/api/v1/x');
      expect(withBasePath('/apps/drydock?a=1')).toBe('/apps/drydock?a=1');
      expect(withBasePath('/apps/drydock')).toBe('/apps/drydock');
    });

    it('does not treat a longer sibling segment as already prefixed', () => {
      setBasePathMeta('/drydock');
      expect(withBasePath('/drydock-other/x')).toBe('/drydock/drydock-other/x');
    });

    it('leaves protocol-relative and absolute urls alone', () => {
      setBasePathMeta('/drydock');
      expect(withBasePath('//cdn.example.com/x')).toBe('//cdn.example.com/x');
      expect(withBasePath('https://example.com/x')).toBe('https://example.com/x');
      expect(withBasePath('relative/x')).toBe('relative/x');
    });

    it('strips a nested base path and falls back to root', () => {
      setBasePathMeta('/apps/drydock/');
      expect(stripBasePath('/apps/drydock/containers/abc')).toBe('/containers/abc');
      expect(stripBasePath('/apps/drydock/')).toBe('/');
      expect(stripBasePath('/apps/drydock')).toBe('/');
      expect(stripBasePath('/apps/drydock-other/x')).toBe('/apps/drydock-other/x');
      expect(stripBasePath('/apps/x')).toBe('/apps/x');
    });

    it('is a no-op without a base path', () => {
      setBasePathMeta(null);
      expect(withBasePath('/api/v1/x')).toBe('/api/v1/x');
      expect(stripBasePath('/api/v1/x')).toBe('/api/v1/x');
    });
  });

  describe('installBasePathFetch', () => {
    it('installs only once while the base path is set, and can be re-armed', () => {
      setBasePathMeta('/drydock');
      const first = vi.fn().mockResolvedValue(new Response('ok'));
      globalThis.fetch = first as unknown as typeof fetch;

      installBasePathFetch();
      const wrapped = globalThis.fetch;
      expect(wrapped).not.toBe(first);

      installBasePathFetch();
      expect(globalThis.fetch).toBe(wrapped);

      resetBasePathFetchForTests();
      installBasePathFetch();
      expect(globalThis.fetch).not.toBe(wrapped);
    });

    it('wraps fetch on the very first call of a fresh module', async () => {
      vi.resetModules();
      const fresh = await import('@/utils/base-path');
      setBasePathMeta('/drydock');
      const original = vi.fn().mockResolvedValue(new Response('ok'));
      globalThis.fetch = original as unknown as typeof fetch;
      fresh.installBasePathFetch();
      await globalThis.fetch('/api/v1/x');
      expect(original).toHaveBeenCalledWith('/drydock/api/v1/x', undefined);
    });

    it('does not wrap fetch at the root', () => {
      setBasePathMeta(null);
      const original = vi.fn();
      globalThis.fetch = original as unknown as typeof fetch;
      installBasePathFetch();
      expect(globalThis.fetch).toBe(original);
    });

    it('prefixes string inputs, forwards init and passes non-string inputs through', async () => {
      setBasePathMeta('/apps/drydock/');
      const original = vi.fn().mockResolvedValue(new Response('ok'));
      globalThis.fetch = original as unknown as typeof fetch;
      installBasePathFetch();

      const init = { credentials: 'include' as const };
      await globalThis.fetch('/api/v1/x', init);
      expect(original).toHaveBeenLastCalledWith('/apps/drydock/api/v1/x', init);

      const url = new URL('http://localhost/api/v1/y');
      await globalThis.fetch(url);
      expect(original).toHaveBeenLastCalledWith(url, undefined);

      const request = new Request('http://localhost/api/v1/z');
      await globalThis.fetch(request);
      expect(original).toHaveBeenLastCalledWith(request, undefined);
    });

    it('re-arming after a reset re-reads the original fetch from the current global', async () => {
      setBasePathMeta('/drydock');
      const a = vi.fn().mockResolvedValue(new Response('a'));
      globalThis.fetch = a as unknown as typeof fetch;
      installBasePathFetch();
      resetBasePathFetchForTests();
      const b = vi.fn().mockResolvedValue(new Response('b'));
      globalThis.fetch = b as unknown as typeof fetch;
      installBasePathFetch();
      await globalThis.fetch('/x');
      expect(b).toHaveBeenCalledWith('/drydock/x', undefined);
      expect(a).not.toHaveBeenCalled();
    });
  });
});
