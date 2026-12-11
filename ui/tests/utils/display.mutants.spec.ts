import { parseServer, registryLabel } from '@/utils/display';

describe('display mutation guards', () => {
  describe('parseServer anchoring', () => {
    it('anchors the match to the start of the input', () => {
      expect(parseServer('first line\nsrv (prod)')).toEqual({
        name: 'first line\nsrv (prod)',
        env: null,
      });
    });

    it('anchors the match to the end of the input', () => {
      expect(parseServer('srv (prod) trailing')).toEqual({
        name: 'srv (prod) trailing',
        env: null,
      });
    });

    it('swallows every space between the name and the env', () => {
      expect(parseServer('srv   (prod)')).toEqual({ name: 'srv', env: 'prod' });
    });

    it('allows the env to follow the name with no space', () => {
      expect(parseServer('srv(prod)')).toEqual({ name: 'srv', env: 'prod' });
    });
  });

  describe('registryLabel host fallback for unparseable URLs', () => {
    it('strips a leading scheme from a URL that fails to parse', () => {
      expect(registryLabel('custom', 'https://exa mple.com/path')).toBe('exa mple.com');
    });

    it('strips only a scheme at the start of the value', () => {
      expect(registryLabel('custom', 'a b://c')).toBe('a b:');
    });
  });
});
