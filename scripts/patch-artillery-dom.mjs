import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Artillery's Cheerio stack still expects domutils 3's isTag re-export.
// Keep the patched domutils 4 traversal code and use its own domhandler.
const requireE2e = createRequire(new URL('../e2e/package.json', import.meta.url));
const entry = requireE2e.resolve('domutils');
const source = readFileSync(entry, 'utf8');
const reexport = 'export { isTag } from "domhandler";\n';
if (!source.startsWith(reexport)) {
  if (!source.includes('export * from "./traversal.js";')) {
    throw new Error('Unexpected domutils entry point. Review the Artillery compatibility patch.');
  }
  writeFileSync(entry, reexport + source);
}

const { load } = requireE2e('cheerio');
const $ = load('<main><p>ready</p></main>');
assert.equal($('main > p').text(), 'ready');
