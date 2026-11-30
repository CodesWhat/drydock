import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { compileHeaderRules, headersFor } from './dast-vercel-headers-proxy.mjs';

const config = JSON.parse(
  readFileSync(new URL('../apps/web/vercel.json', import.meta.url), 'utf8'),
);
const rules = compileHeaderRules(config);

test('catch-all headers apply to every path', () => {
  for (const path of ['/', '/docs/v1.9/api', '/robots.txt']) {
    const headers = headersFor(rules, path);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.ok(headers['permissions-policy']);
  }
});

test('the API CSP only applies under /api', () => {
  assert.ok(headersFor(rules, '/api/search')['content-security-policy']);
  assert.ok(headersFor(rules, '/api')['content-security-policy'] === undefined);
  assert.equal(headersFor(rules, '/docs')['content-security-policy'], undefined);
});

test('static asset rules match by extension and prefix', () => {
  assert.match(headersFor(rules, '/_next/static/a/b.js')['cache-control'], /immutable/u);
  assert.match(headersFor(rules, '/logo.png')['cache-control'], /max-age=86400/u);
});
