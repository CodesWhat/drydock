import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The Playwright image pin has to move with @playwright/test. Renovate groups
// the two, but the image half only moves if the regex manager sees every file
// that pins PLAYWRIGHT_IMAGE and captures the digest along with the tag.
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(`${repoRoot}/${path}`, 'utf8');

const pinnedFiles = ['.github/workflows/e2e-playwright.yml', '.github/workflows/ci-verify.yml'];

interface CustomManager {
  managerFilePatterns?: string[];
  matchStrings?: string[];
}

function findManager(): CustomManager {
  const config = JSON.parse(read('renovate.json')) as { customManagers?: CustomManager[] };
  const manager = config.customManagers?.find((m) =>
    m.matchStrings?.some((s) => s.includes('PLAYWRIGHT_IMAGE')),
  );
  if (!manager) {
    throw new Error('no Renovate custom manager for PLAYWRIGHT_IMAGE');
  }
  return manager;
}

function toRegExp(pattern: string): RegExp {
  // Renovate wraps regex file patterns in slashes.
  return new RegExp(pattern.replace(/^\//, '').replace(/\/$/, ''));
}

describe('Renovate Playwright image manager', () => {
  test.each(pinnedFiles)('covers %s', (file) => {
    const patterns = findManager().managerFilePatterns ?? [];
    expect(patterns.some((p) => toRegExp(p).test(file))).toBe(true);
  });

  test.each(pinnedFiles)('captures tag and digest of the pin in %s', (file) => {
    const matchString = findManager().matchStrings?.[0] ?? '';
    const match = new RegExp(matchString).exec(read(file));
    expect(match?.groups?.currentValue).toMatch(/^v\d+\.\d+\.\d+-noble$/);
    expect(match?.groups?.currentDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  test('every file pins the same image', () => {
    const pins = pinnedFiles.map((f) => /PLAYWRIGHT_IMAGE:\s+(\S+)/.exec(read(f))?.[1]);
    expect(new Set(pins).size).toBe(1);
  });
});
