import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

function undeclaredVolumes(markdown) {
  const missing = [];
  for (const [, block] of markdown.matchAll(/```ya?ml[^\n]*\n([\s\S]*?)\n```/gu)) {
    if (!/^services:/mu.test(block)) {
      continue;
    }
    const declared = /^volumes:\n((?: .*(?:\n|$))*)/mu.exec(block)?.[1] ?? '';
    for (const [, name] of block.matchAll(
      /^ +- ["']?([A-Za-z0-9][\w.-]*):\/[^\s"']*["']?\s*$/gmu,
    )) {
      if (!new RegExp(`^ {2}${name.replaceAll('.', '\\.')}:`, 'mu').test(declared)) {
        missing.push(name);
      }
    }
  }
  return missing;
}

test('Compose examples declare the named volumes they mount', () => {
  for (const root of ['content/docs/current', 'content/docs/v1.9']) {
    for (const path of readdirSync(root, { recursive: true }).filter((p) => p.endsWith('.mdx'))) {
      assert.deepEqual(undeclaredVolumes(readFileSync(join(root, path), 'utf8')), [], path);
    }
  }
});

test('the check sees a missing declaration', () => {
  const example = (tail) =>
    `\`\`\`yaml\nservices:\n  app:\n    volumes:\n      - data:/data\n      - ./here:/there\n${tail}\`\`\``;
  assert.deepEqual(undeclaredVolumes(example('')), ['data']);
  assert.deepEqual(undeclaredVolumes(example('\nvolumes:\n  data:\n')), []);
});
