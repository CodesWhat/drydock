import { isSupportedLocale } from '../i18n/locales';
import { RADIUS_PRESET_IDS } from './radius';
import type { ViewMode } from './schema';

export const THEME_FAMILIES = new Set([
  'one-dark',
  'github',
  'dracula',
  'catppuccin',
  'gruvbox',
  'ayu',
]);

export const THEME_VARIANTS = new Set(['dark', 'light', 'system']);

export const FONT_FAMILIES = new Set([
  'ibm-plex-mono',
  'jetbrains-mono',
  'source-code-pro',
  'inconsolata',
  'commit-mono',
  'comic-mono',
]);

export const ICON_LIBRARIES = new Set([
  'ph-duotone',
  'ph',
  'lucide',
  'tabler',
  'heroicons',
  'iconoir',
  'fa6-solid',
]);

export const TABLE_ACTIONS = new Set(['icons', 'buttons']);

export const RADIUS_PRESETS = new Set<string>(RADIUS_PRESET_IDS);

export function isViewMode(v: unknown): v is ViewMode {
  return v === 'table' || v === 'cards';
}

export function isValidScale(v: unknown): v is number {
  return typeof v === 'number' && v >= 0.8 && v <= 1.5;
}

export function isValidFontSize(v: unknown): v is number {
  return typeof v === 'number' && v >= 0.8 && v <= 1.3;
}

/**
 * Normalise a stored update-kind filter to the multi-select array form. Accepts
 * the legacy single string ('all' or one kind) and the current string array;
 * 'all', empty strings and non-strings collapse away, and an empty result means
 * "all containers".
 */
export function normalizeKindFilter(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  const kinds = items.filter(
    (item): item is string => typeof item === 'string' && item !== '' && item !== 'all',
  );
  return [...new Set(kinds)];
}

export function isValidLocale(v: unknown): boolean {
  return isSupportedLocale(v);
}
