import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The MIT license requires the upstream WUD copyright notice to be retained
// in copies and substantial portions of the software, including the image.
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const read = (name: string) => readFileSync(`${repoRoot}/${name}`, 'utf8');

describe('license attribution', () => {
  test('LICENSE keeps the upstream WUD notice above the CodesWhat line', () => {
    const license = read('LICENSE');
    const upstream = license.search(/Copyright \(c\) \[?2019\]? \[?Manfred Martin\]?/);
    const ours = license.search(/Copyright \(c\) 2025-2026 CodesWhat/);
    expect(upstream).toBeGreaterThanOrEqual(0);
    expect(ours).toBeGreaterThan(upstream);
    expect(license).toContain('Permission is hereby granted, free of charge');
  });

  test('NOTICE credits WUD, Manfred Martin and the MIT license', () => {
    const notice = read('NOTICE');
    expect(notice).toMatch(/WUD/);
    expect(notice).toMatch(/Manfred Martin/);
    expect(notice).toMatch(/MIT/);
  });

  test('the final Dockerfile stage copies LICENSE and NOTICE', () => {
    const stages = read('Dockerfile').split(/^FROM /m);
    const last = stages[stages.length - 1];
    const copies = last.split('\n').filter((l) => /^COPY\s/.test(l.trim()));
    expect(copies.some((l) => /\bLICENSE\b/.test(l) && /\bNOTICE\b/.test(l))).toBe(true);
  });

  test('.dockerignore does not drop LICENSE or NOTICE', () => {
    const rules = read('.dockerignore')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
    for (const file of ['LICENSE', 'NOTICE']) {
      const dropped = rules.some((r) => {
        const re = new RegExp(`^${r.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}/?$`);
        return re.test(file);
      });
      expect(dropped).toBe(false);
    }
  });
});
