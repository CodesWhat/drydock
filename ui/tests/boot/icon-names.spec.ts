import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { iconMap } from '@/icons';

// A name with no iconMap entry is handed to iconify as-is and renders as an
// empty box: the button or heading keeps its space and shows nothing.
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(vue|ts)$/u.test(entry.name) ? [path] : [];
  });
}

// Registry logos (sh-, si-) come from a different icon source.
const PATTERNS = [
  /<AppIcon(?:Button)?\b[^>]*?\s(?:name|icon)="([a-z][a-z-]*)"/gu,
  /<AppIcon(?:Button)?\b[^>]*?\s:(?:name|icon)="[^"?]*\?\s*'([a-z][a-z-]*)'\s*:\s*'[a-z][a-z-]*'"/gu,
  /<AppIcon(?:Button)?\b[^>]*?\s:(?:name|icon)="[^"?]*\?\s*'[a-z][a-z-]*'\s*:\s*'([a-z][a-z-]*)'"/gu,
  /\bicon:\s*'([a-z][a-z-]*)'/gu,
];

describe('icon names used in the source', () => {
  it('are all defined in iconMap', () => {
    const missing = new Set<string>();
    for (const file of sourceFiles(resolve(process.cwd(), 'src'))) {
      const source = readFileSync(file, 'utf-8');
      for (const pattern of PATTERNS) {
        for (const [, name] of source.matchAll(pattern)) {
          if (!/^(sh|si)-/u.test(name) && !iconMap[name]) missing.add(name);
        }
      }
    }
    expect([...missing].sort()).toEqual([]);
  });
});
