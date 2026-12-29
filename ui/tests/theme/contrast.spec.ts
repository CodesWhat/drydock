/**
 * Every theme's text must reach WCAG AA (4.5:1) on the surfaces it is drawn on. The ratios are
 * computed from tokens.css itself, so a new theme or an edited colour cannot slip below.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { themeFamilies } from '@/theme/palettes';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const tokens = read('src/theme/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
const styles = read('src/style.css');
// The log viewer's footer status lightens its status colour towards white.
const logStatusShare =
  Number(
    read('src/components/AppLogViewer.vue').match(
      /\.log-status-label \{\s*color: color-mix\(in srgb, var\(--log-status\) (\d+)%, white\)/,
    )?.[1],
  ) / 100;

type Rgb = [number, number, number];
type Variant = 'dark' | 'light';
type Vars = Record<string, string>;

const blocks = [...tokens.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selector, body]) => ({
  selectors: selector.split(/,\s*\n/).map((s) => s.trim()),
  vars: Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
  ) as Vars,
}));
const blockFor = (selector: string) => blocks.find((b) => b.selectors.includes(selector))?.vars;
const codeSelector = blocks
  .flatMap((b) => b.selectors)
  .find((s) => s.startsWith('html.light :is(.dd-bg-code'));

function themeVars(family: string, variant: Variant): Vars {
  return {
    ...blockFor(':root'),
    ...(variant === 'light' ? blockFor('html.light') : {}),
    ...blockFor(`html.theme-${family}.${variant}`),
  };
}

function split(args: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const char of args) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim());
}

const mix = (a: Rgb, b: Rgb, share: number) =>
  a.map((v, i) => v * share + b[i] * (1 - share)) as Rgb;
// Browsers and checkers disagree on rounding blended channels (halves go either way), so a pair
// has to pass unrounded and rounded both ways.
const ROUNDINGS = [(v: number) => v, Math.round, (v: number) => Math.ceil(v - 0.5)];

function color(vars: Vars, value: string): Rgb {
  const ref = value.match(/^var\((--[\w-]+)\)$/);
  if (ref) return color(vars, vars[ref[1]]);
  if (value === 'white') return [255, 255, 255];
  if (value.startsWith('color-mix(in srgb,')) {
    const [first, second] = split(value.slice('color-mix(in srgb,'.length, -1));
    const [, name, percent] = first.match(/^(.*?)\s+(\d+)%$/) ?? [];
    return mix(
      color(vars, name),
      color(vars, second.replace(/\s+\d+%$/, '')),
      Number(percent) / 100,
    );
  }
  const hex = value.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) throw new Error(`Unsupported colour: ${value}`);
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const STATUS = [
  'success',
  'danger',
  'warning',
  'caution',
  'info',
  'primary',
  'alt',
  'neutral',
] as const;

/** Everything that fails, as readable lines, so one run shows the whole list. */
function failures(vars: Vars, variant: Variant): string[] {
  const c = (name: string) => color(vars, `var(--dd-${name})`);
  const out: string[] = [];
  const check = (label: string, text: Rgb, background: Rgb) => {
    const value = Math.min(
      ...ROUNDINGS.map((round) => ratio(text.map(round) as Rgb, background.map(round) as Rgb)),
    );
    if (!(value >= 4.5)) out.push(`${label} ${value.toFixed(2)}`);
  };
  const tint = (status: string, under: Rgb) => mix(c(status), under, 0.15);

  const surfaces: Record<string, Rgb> = {
    page: c('bg'),
    sidebar: c('bg-sidebar'),
    card: c('bg-card'),
    elevated: c('bg-elevated'),
    inset: c('bg-inset'),
  };
  const zebra = c('zebra-stripe');
  const band = color(vars, vars['--dd-widget-band']);
  const selected = color(vars, vars['--dd-widget-selected']);
  const activeNav = mix(c('primary'), c('bg-sidebar'), variant === 'light' ? 0.1 : 0.15);
  const code: Record<string, Rgb> = { code: c('bg-code'), codeFooter: c('log-footer-bg') };

  // Light themes keep code surfaces dark, with their own text values.
  const codeVars =
    variant === 'light' ? { ...vars, ...blockFor(codeSelector as string) } : (vars as Vars);
  const onCode = (name: string) => color(codeVars, `var(--dd-${name})`);

  for (const status of STATUS) {
    const backgrounds = { ...surfaces, zebra, activeNav };
    for (const kind of ['text', 'badge']) {
      const text = c(`${status}-${kind}`);
      for (const [name, background] of Object.entries(backgrounds)) {
        check(`${status}-${kind} on ${name}`, text, background);
        check(`${status}-${kind} on ${status} tint over ${name}`, text, tint(status, background));
      }
      check(`${status}-${kind} on widget band`, text, band);
      for (const [name, background] of Object.entries(code)) {
        check(`${status}-${kind} on ${name}`, onCode(`${status}-${kind}`), background);
        check(
          `${status}-${kind} on ${status} tint over ${name}`,
          onCode(`${status}-${kind}`),
          tint(status, background),
        );
      }
    }
  }

  for (const token of ['text', 'text-secondary', 'text-muted']) {
    check(`${token} on zebra`, c(token), zebra);
    for (const [name, background] of Object.entries(surfaces)) {
      check(`${token} on ${name}`, c(token), background);
      for (const status of STATUS) {
        check(`${token} on ${status} tint over ${name}`, c(token), tint(status, background));
      }
    }
    for (const [name, background] of Object.entries(code)) {
      check(`${token} on ${name}`, onCode(token), background);
    }
  }

  for (const token of ['log-text', 'log-text-muted']) {
    for (const [name, background] of Object.entries(code)) {
      check(`${token} on ${name}`, c(token), background);
      check(`${token} on primary tint over ${name}`, c(token), tint('primary', background));
    }
  }

  for (const status of ['success', 'warning', 'danger']) {
    const label = mix(c(status), [255, 255, 255], logStatusShare);
    check(`log status ${status} on codeFooter`, label, code.codeFooter);
  }

  // Keyboard key caps sit on the border colour.
  check('text-secondary on key cap', c('text-secondary'), c('border'));

  check('button-text on button fill', c('button-text'), c('border-strong'));
  check('primary-fg on primary fill', c('primary-fg'), c('primary'));
  check('danger-fg on danger fill', c('danger-fg'), c('danger'));
  const bandText = color(vars, vars['--dd-band-text']);
  check('band-text on widget band', bandText, band);
  check('band-text on selected widget control', bandText, selected);
  check('band-link on widget band', color(vars, vars['--dd-band-link']), band);
  return out;
}

const themes = themeFamilies.flatMap(({ id }) =>
  (['dark', 'light'] as const).map((variant) => [id, variant] as const),
);

describe('theme text contrast', () => {
  it.each(themes)('%s %s defines its own palette', (family, variant) => {
    if (family === 'one-dark' && variant === 'dark') return;
    expect(blockFor(`html.theme-${family}.${variant}`)?.['--dd-bg']).toBeDefined();
  });

  it.each(themes)('%s %s text reaches 4.5:1 on every surface', (family, variant) => {
    expect(failures(themeVars(family, variant), variant)).toEqual([]);
  });

  it('gives the shared text classes the text variant, not the fill colour', () => {
    for (const status of STATUS) {
      expect(styles).toContain(`.dd-text-${status} {\n  color: var(--dd-${status}-text);`);
    }
    expect(styles).toMatch(/\.text-drydock-secondary \{\s*color: var\(--dd-primary-text\);/);
  });

  it('does not fade the search scope counts below their chip text', () => {
    expect(read('src/layouts/AppLayout.vue')).toMatch(
      /<span class="text-3xs">\{\{ searchScopeCounts\[scopeOption\.id\] \}\}<\/span>/,
    );
  });

  it.each([
    'src/components/AppButton.vue',
    'src/components/agents/AgentDetailLogsTab.vue',
    'src/views/DashboardView.vue',
  ])('%s does not fade text on hover', (path) => {
    expect(read(path)).not.toContain('hover:opacity');
  });

  // The panel is already tinted, so a second tint on its button drops the label under 4.5:1.
  it('draws the update panel button on the card surface', () => {
    const panel = read('src/components/containers/UpdateStatusPanel.vue');
    expect(panel).toContain('class="update-cta w-full min-h-11"');
    expect(panel).toMatch(/\.update-cta:enabled \{\s*background-color: var\(--dd-bg-card\);/);
  });

  it('leaves icons on the base colour', () => {
    for (const status of STATUS) {
      expect(styles).toMatch(
        new RegExp(`iconify-icon \\{[^}]*--dd-${status}-text: var\\(--dd-${status}\\);`),
      );
    }
  });
});
