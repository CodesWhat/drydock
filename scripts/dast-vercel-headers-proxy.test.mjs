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
  assert.ok(headersFor(rules, '/api')['content-security-policy']);
  assert.equal(headersFor(rules, '/docs')['content-security-policy'], undefined);
});

test('static asset rules match by extension and prefix', () => {
  assert.match(headersFor(rules, '/_next/static/a/b.js')['cache-control'], /immutable/u);
  assert.match(headersFor(rules, '/logo.png')['cache-control'], /max-age=86400/u);
});

test('Cross-Origin-Resource-Policy covers pages and skips assets and the API', () => {
  for (const path of ['/', '/docs/quickstart', '/security/trivy-supply-chain-march-2026']) {
    assert.equal(headersFor(rules, path)['cross-origin-resource-policy'], 'same-origin', path);
  }
  for (const path of ['/og-image.png', '/_next/static/chunk.js', '/api/search', '/robots.txt']) {
    assert.equal(headersFor(rules, path)['cross-origin-resource-policy'], undefined, path);
  }
});

test('named parameters still compile while (?: and (?! groups stay intact', () => {
  const [rule] = compileHeaderRules({
    headers: [
      { source: '/:slug/((?!api/).*\\.(?:png|jpg))', headers: [{ key: 'X-T', value: '1' }] },
    ],
  });
  assert.ok(rule.matcher.test('/a/b.png'));
  assert.ok(!rule.matcher.test('/a/api/b.png'));
});
