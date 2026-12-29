import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(resolve(process.cwd(), 'src/components/AppLogViewer.vue'), 'utf8');
const surface = source.match(/\.log-surface \{([^}]*)\}/)?.[1] ?? '';

describe('AppLogViewer dark surface', () => {
  it('puts the whole viewer on the dark-surface palette, footer and empty state included', () => {
    expect(source).toMatch(
      /class="log-surface [^"]*"\s+:style="\{ backgroundColor: 'var\(--dd-bg-code\)' \}"/,
    );
    expect(surface).toContain('--dd-text-muted:');
  });

  it('lightens the status label so it stays readable on the dark footer', () => {
    expect(source).toContain('class="log-status-label font-semibold"');
    expect(source).toMatch(
      /\.log-status-label \{\s*color: color-mix\(in srgb, var\(--log-status\) \d+%, white\)/,
    );
  });

  it.each(['--dd-bg', '--dd-text', '--dd-bg-elevated'])(
    'overrides %s so selects and toggles stay readable in light themes',
    (name) => {
      expect(surface).toContain(`${name}:`);
    },
  );
});
