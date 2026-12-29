import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const styleSource = readFileSync(join(process.cwd(), 'src/style.css'), 'utf8');
const loginSource = readFileSync(join(process.cwd(), 'src/views/LoginView.vue'), 'utf8');

/** Body of the `no-preference` media block that holds `selector`. */
function motionBlock(source: string, selector: string): string {
  const escaped = selector.replace('.', '\\.');
  const match = source.match(
    new RegExp(
      `@media \\(prefers-reduced-motion: no-preference\\) \\{\\s*${escaped} \\{([^}]*)\\}`,
    ),
  );
  return match?.[1] ?? '';
}

describe('decorative motion', () => {
  it('pulses the unread badge once, and only without reduced motion', () => {
    expect(motionBlock(styleSource, '.badge-pulse')).toMatch(
      /animation: pulse-badge var\(--dd-duration-pulse\) ease-in-out 1;/,
    );
    expect(styleSource.match(/\.badge-pulse \{/g)).toHaveLength(1);
  });

  it('bounces the sign-in whale once, and only without reduced motion', () => {
    expect(motionBlock(loginSource, '.login-logo')).toMatch(
      /animation: bounce var\(--dd-duration-pulse\) ease-in-out 1;/,
    );
    expect(loginSource.match(/\.login-logo \{/g)).toHaveLength(1);
  });
});
