import {
  displayGroupName,
  maturityColor,
  parseServer,
  registryColorBg,
  registryColorText,
  registryLabel,
  serverBadgeColor,
  suggestedTagColor,
  updateInsightColor,
  updateKindColor,
} from '@/utils/display';

describe('display utilities', () => {
  describe('parseServer', () => {
    it('extracts name and env from "name (env)" format', () => {
      expect(parseServer('my-server (prod)')).toEqual({ name: 'my-server', env: 'prod' });
    });

    it('handles env with spaces', () => {
      expect(parseServer('host (staging us-east)')).toEqual({
        name: 'host',
        env: 'staging us-east',
      });
    });

    it('returns name only when no parentheses present', () => {
      expect(parseServer('Local')).toEqual({ name: 'Local', env: null });
    });

    it('handles empty string', () => {
      expect(parseServer('')).toEqual({ name: '', env: null });
    });
  });

  describe('serverBadgeColor', () => {
    it('returns success colors for prod env', () => {
      const c = serverBadgeColor('server (prod)');
      expect(c.bg).toBe('var(--dd-success-muted)');
      expect(c.text).toBe('var(--dd-success-text)');
    });

    it('returns warning colors for staging env', () => {
      const c = serverBadgeColor('server (staging)');
      expect(c.bg).toBe('var(--dd-warning-muted)');
      expect(c.text).toBe('var(--dd-warning-text)');
    });

    it('returns neutral colors for unknown env', () => {
      const c = serverBadgeColor('server (dev)');
      expect(c.bg).toBe('var(--dd-neutral-muted)');
      expect(c.text).toBe('var(--dd-neutral-text)');
    });

    it('returns neutral colors when no env', () => {
      const c = serverBadgeColor('Local');
      expect(c.bg).toBe('var(--dd-neutral-muted)');
      expect(c.text).toBe('var(--dd-neutral-text)');
    });
  });

  describe('registryLabel', () => {
    it('maps dockerhub', () => {
      expect(registryLabel('dockerhub')).toBe('Dockerhub');
    });

    it('maps ghcr', () => {
      expect(registryLabel('ghcr')).toBe('GHCR');
    });

    it('maps unknown to Custom', () => {
      expect(registryLabel('custom')).toBe('Custom');
      expect(registryLabel('whatever')).toBe('Custom');
    });

    it('uses registry host label for custom registry URLs', () => {
      expect(
        (registryLabel as any)('custom', 'https://myacr.azurecr.io/v2/library/nginx', 'acr'),
      ).toBe('myacr.azurecr.io');
    });

    it('falls back to host parsing for non-URL registry strings', () => {
      expect((registryLabel as any)('custom', 'ghcr.io/org/image', 'custom-reg')).toBe('ghcr.io');
    });

    it('uses custom registry name when parsed host is unavailable', () => {
      expect((registryLabel as any)('custom', '/v2/library/nginx', '  Internal ACR  ')).toBe(
        'Internal ACR',
      );
    });

    it('does not use registry name when it is "custom" or blank', () => {
      expect((registryLabel as any)('custom', '   ', ' custom ')).toBe('Custom');
      expect((registryLabel as any)('custom', '/v2/library/nginx', '   ')).toBe('Custom');
    });

    it('uses t for the Custom fallback when provided', () => {
      const t = (key: string) => `[${key}]`;
      expect(registryLabel('unknown', undefined, undefined, t)).toBe('[common.display.custom]');
    });

    it('does not call t for named registries', () => {
      const t = (key: string) => `[${key}]`;
      expect(registryLabel('dockerhub', undefined, undefined, t)).toBe('Dockerhub');
      expect(registryLabel('ghcr', undefined, undefined, t)).toBe('GHCR');
    });
  });

  describe('registryColorBg', () => {
    it('returns info-muted for dockerhub', () => {
      expect(registryColorBg('dockerhub')).toBe('var(--dd-info-muted)');
    });

    it('returns alt-muted for ghcr', () => {
      expect(registryColorBg('ghcr')).toBe('var(--dd-alt-muted)');
    });

    it('returns neutral-muted for unknown', () => {
      expect(registryColorBg('custom')).toBe('var(--dd-neutral-muted)');
    });
  });

  describe('registryColorText', () => {
    it('returns info for dockerhub', () => {
      expect(registryColorText('dockerhub')).toBe('var(--dd-info-text)');
    });

    it('returns alt for ghcr', () => {
      expect(registryColorText('ghcr')).toBe('var(--dd-alt-text)');
    });

    it('returns neutral for unknown', () => {
      expect(registryColorText('custom')).toBe('var(--dd-neutral-text)');
    });
  });

  describe('updateKindColor', () => {
    it('returns danger for major', () => {
      expect(updateKindColor('major')).toEqual({
        bg: 'var(--dd-danger-muted)',
        text: 'var(--dd-danger-text)',
      });
    });

    it('returns warning for minor', () => {
      expect(updateKindColor('minor')).toEqual({
        bg: 'var(--dd-warning-muted)',
        text: 'var(--dd-warning-text)',
      });
    });

    it('returns primary for patch', () => {
      expect(updateKindColor('patch')).toEqual({
        bg: 'var(--dd-primary-muted)',
        text: 'var(--dd-primary-text)',
      });
    });

    it('returns caution for digest so an image update reads as an update (#1811)', () => {
      expect(updateKindColor('digest')).toEqual({
        bg: 'var(--dd-caution-muted)',
        text: 'var(--dd-caution-text)',
      });
    });

    it('returns transparent for null', () => {
      expect(updateKindColor(null)).toEqual({ bg: 'transparent', text: 'transparent' });
    });

    it('returns a visible neutral badge for an unrecognized-but-present kind (#display-honesty)', () => {
      // A malformed/future backend kind should never render as silently invisible —
      // only null/no-kind gets the transparent treatment.
      expect(updateKindColor('unknown-kind')).toEqual({
        bg: 'var(--dd-neutral-muted)',
        text: 'var(--dd-neutral-text)',
      });
    });

    it('distinguishes the neutral fallback from the null/transparent branch', () => {
      expect(updateKindColor('')).toEqual({
        bg: 'var(--dd-neutral-muted)',
        text: 'var(--dd-neutral-text)',
      });
      expect(updateKindColor(null)).not.toEqual(updateKindColor('bogus'));
    });
  });

  describe('maturityColor', () => {
    it('returns warning colors for fresh', () => {
      expect(maturityColor('fresh')).toEqual({
        bg: 'color-mix(in srgb, var(--dd-warning) 35%, var(--dd-bg-card))',
        text: 'var(--dd-text)',
      });
    });

    it('returns info colors for settled', () => {
      expect(maturityColor('settled')).toEqual({
        bg: 'color-mix(in srgb, var(--dd-info) 35%, var(--dd-bg-card))',
        text: 'var(--dd-text)',
      });
    });

    it('returns transparent for null', () => {
      expect(maturityColor(null)).toEqual({ bg: 'transparent', text: 'transparent' });
    });
  });

  describe('suggestedTagColor', () => {
    it('returns alt colors', () => {
      expect(suggestedTagColor()).toEqual({
        bg: 'var(--dd-alt-muted)',
        text: 'var(--dd-alt-text)',
      });
    });
  });

  describe('updateInsightColor', () => {
    it('returns info colors, distinct from every updateKindColor() kind (#498)', () => {
      const insightColor = updateInsightColor();
      expect(insightColor).toEqual({
        bg: 'var(--dd-info-muted)',
        text: 'var(--dd-info-text)',
      });
      for (const kind of ['major', 'minor', 'patch', 'digest'] as const) {
        const kindColor = updateKindColor(kind);
        expect(insightColor.bg).not.toBe(kindColor.bg);
        expect(insightColor.text).not.toBe(kindColor.text);
      }
    });
  });

  describe('displayGroupName', () => {
    it('returns undefined for __ungrouped__ sentinel', () => {
      expect(displayGroupName('__ungrouped__')).toBeUndefined();
    });

    it('returns undefined for __flat__ sentinel', () => {
      expect(displayGroupName('__flat__')).toBeUndefined();
    });

    it('returns undefined for null', () => {
      expect(displayGroupName(null)).toBeUndefined();
    });

    it('returns undefined for undefined', () => {
      expect(displayGroupName(undefined)).toBeUndefined();
    });

    it('returns undefined for empty string', () => {
      expect(displayGroupName('')).toBeUndefined();
    });

    it('returns undefined for whitespace-only string', () => {
      expect(displayGroupName('   ')).toBeUndefined();
    });

    it('returns undefined for __ungrouped__ with surrounding whitespace', () => {
      expect(displayGroupName('  __ungrouped__  ')).toBeUndefined();
    });

    it('returns the trimmed name for a real group name', () => {
      expect(displayGroupName('tdarr_node')).toBe('tdarr_node');
    });

    it('trims leading/trailing whitespace from real group names', () => {
      expect(displayGroupName('  my-stack  ')).toBe('my-stack');
    });

    it('passes through valid group names unchanged', () => {
      expect(displayGroupName('arr-stack')).toBe('arr-stack');
    });
  });
});
