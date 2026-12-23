import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const config = readFileSync(fileURLToPath(new URL('../.qlty/qlty.toml', import.meta.url)), 'utf8');

const scripts = [...config.matchAll(/^script = "(.*trufflehog.*)"$/gmu)].map((match) => match[1]);

test('qlty.toml overrides the TruffleHog driver command', () => {
  assert.equal(scripts.length, 1);
  assert.match(config, /^\[\[plugins\.definitions\.trufflehog\.drivers\.lint\.version\]\]$/mu);
  assert.match(scripts[0], /^node scripts\/qlty-trufflehog\.mjs filesystem /u);
  assert.match(scripts[0], / --fail-on-scan-errors /u);
  // Without a runtime Qlty's plugin environment has no node on PATH.
  assert.match(config, /^\[plugins\.definitions\.trufflehog\]\nruntime = "node"$/mu);
  // A cached clean result would outlive an edit to the reviewed list.
  assert.match(config, /^cache_results = false$/mu);
});

test('TruffleHog never sends a candidate secret to a remote host', () => {
  for (const script of scripts) {
    assert.match(script, / --no-verification /u);
    assert.match(script, / --no-update /u);
    assert.doesNotMatch(script, /--only-verified/u);
  }
});

test('TruffleHog still reports every match without verification', () => {
  // --only-verified with verification off reports nothing, and the default
  // --results drops matches that contain a wordlist term.
  for (const script of scripts) {
    assert.match(script, / --results=verified,unknown,unverified,filtered_unverified /u);
    assert.match(script, / --json --fail /u);
  }
});

test('TruffleHog findings are only ignored in test files, one detector at a time', () => {
  const testFile = /(?:\.(?:test|spec)\.ts|^test\/qa-agent-test\.yml)$/u;
  const blocks = config
    .split(/^(?=\[)/mu)
    .filter((block) => block.startsWith('[[triage]]') && block.includes('"trufflehog:'));
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    const files = block.match(/^match\.file_patterns = \[([^\]]*)\]$/mu);
    assert.ok(files, 'a TruffleHog triage rule needs file_patterns');
    for (const [, pattern] of files[1].matchAll(/"([^"]+)"/gu)) {
      assert.match(pattern, testFile);
    }
  }
  for (const block of config.split(/^(?=\[)/mu).filter((part) => part.startsWith('[[exclude]]'))) {
    assert.doesNotMatch(block, /trufflehog"/u);
  }
});
