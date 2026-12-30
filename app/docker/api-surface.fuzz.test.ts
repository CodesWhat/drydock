import { fc, test as fcTest } from '@fast-check/vitest';
import { describe, expect, it } from 'vitest';
import { matchDockerApiRequest, normalizeDockerApiPath } from './api-surface.js';

// Written out by hand rather than read from the source, so a route that widens shows up here.
// `{id}` is one path segment; `{name}` is an image reference of one or more segments.
const ROUTES = [
  ['GET', '/containers/json', 'read'],
  ['GET', '/images/json', 'read'],
  ['GET', '/info', 'read'],
  ['GET', '/version', 'read'],
  ['GET', '/events', 'read'],
  ['GET', '/services/{id}', 'read'],
  ['GET', '/networks', 'read'],
  ['GET', '/system/df', 'cleanup'],
  ['POST', '/networks/prune', 'cleanup'],
  ['POST', '/build/prune', 'cleanup'],
  ['POST', '/images/prune', 'cleanup'],
  ['POST', '/images/create', 'update'],
  ['POST', '/containers/create', 'update'],
  ['POST', '/volumes/create', 'scanner'],
  ['GET', '/volumes', 'scanner'],
  ['GET', '/containers/{id}/json', 'read'],
  ['GET', '/containers/{id}/stats', 'read'],
  ['GET', '/containers/{id}/logs', 'scanner'],
  ['POST', '/containers/{id}/attach', 'scanner'],
  ['PUT', '/containers/{id}/archive', 'scanner'],
  ['GET', '/containers/{id}/archive', 'scanner'],
  ['POST', '/containers/{id}/start', 'update'],
  ['POST', '/containers/{id}/stop', 'update'],
  ['POST', '/containers/{id}/restart', 'update'],
  ['POST', '/containers/{id}/kill', 'update'],
  ['POST', '/containers/{id}/rename', 'update'],
  ['POST', '/containers/{id}/wait', 'update'],
  ['DELETE', '/containers/{id}', 'update'],
  ['POST', '/containers/{id}/exec', 'exec'],
  ['POST', '/exec/{id}/start', 'exec'],
  ['GET', '/exec/{id}/json', 'exec'],
  ['GET', '/images/{name}/json', 'read'],
  ['DELETE', '/images/{name}', 'update'],
  ['DELETE', '/volumes/{id}', 'cleanup'],
  ['GET', '/volumes/{id}', 'cleanup'],
  ['POST', '/networks/{id}/connect', 'update'],
] as const;

const VERSION_PREFIX = /^\/v\d+\.\d+(?=\/)/;

function withoutQuery(target: string): string {
  return target.split('?', 1)[0];
}

function fits(template: string, path: string): boolean {
  const want = template.split('/').slice(1);
  const got = path.split('/').slice(1);
  const same = (part: string, value: string | undefined) =>
    part === '{id}' ? value !== undefined && value !== '' : part === value;
  const nameAt = want.indexOf('{name}');
  if (nameAt === -1) {
    return want.length === got.length && want.every((part, i) => same(part, got[i]));
  }
  const tail = want.slice(nameAt + 1);
  const nameEnd = got.length - tail.length;
  return (
    nameEnd > nameAt &&
    want.slice(0, nameAt).every((part, i) => same(part, got[i])) &&
    got.slice(nameAt, nameEnd).every((part) => part !== '') &&
    tail.every((part, i) => same(part, got[nameEnd + i]))
  );
}

// Control, format (bidi included) and whitespace characters of any script.
const CONTROL_SPACE_OR_BACKSLASH = /[\p{Cc}\p{Cf}\s\\]/u;

const asciiUpperCase = (value: string) => value.replace(/[a-z]/g, (letter) => letter.toUpperCase());

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function expectUnambiguousPath(path: string): void {
  expect(path.startsWith('/')).toBe(true);
  expect(path).not.toMatch(CONTROL_SPACE_OR_BACKSLASH);
  expect(path).not.toMatch(/%(?:2e|2f|5c|00)/i);
  expect(path).not.toContain('?');
  if (path !== '/') {
    const segments = path.slice(1).split('/');
    expect(segments.filter((part) => part === '' || part === '.' || part === '..')).toEqual([]);
    expect(decodeOnce(path).split('/')).not.toContain('..');
  }
}

const hostileSegment = fc.constantFrom(
  '',
  '.',
  '..',
  '%2e',
  '%2E%2e',
  '.%2e',
  '%2f',
  '%2F',
  '%5c',
  '%00',
  '%252e%252e',
  '%',
  '\\',
  'a\\b',
  ' ',
  '\t',
  '\r\n',
  '\0',
  '\x7f',
  '\u0080',
  '\u0085',
  '\u00a0',
  '\u200b',
  '\u2028',
  '\u202e',
  '\u3000',
  'a\ufeffb',
  '#',
  ';',
  'v1.41',
);

const routeWord = fc.constantFrom(
  ...new Set(ROUTES.flatMap(([, path]) => path.split('/').slice(1))),
);

const segment = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('abc123', 'ghcr.io', 'repo:1.2.3', 'sha256:00ff') },
  { weight: 3, arbitrary: routeWord },
  { weight: 2, arbitrary: hostileSegment },
  { weight: 1, arbitrary: fc.string({ unit: 'binary-ascii', maxLength: 8 }) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 6 }) },
);

const versionPrefix = fc.constantFrom('', '', '/v1.41', '/v1.24', '/v1.1/v1.2', '/v1', '/V1.41');
const query = fc.oneof(
  fc.constant(''),
  fc.string({ unit: 'binary', maxLength: 30 }).map((value) => `?${value}`),
  fc.constantFrom('?a=1', '?/../..', '?%2e%2e', '??', '?path=/etc/../x'),
);

// A route with its placeholders filled, then optionally damaged by an extra segment.
const nearRoute = fc
  .tuple(
    fc.constantFrom(...ROUTES),
    segment,
    fc.array(segment, { minLength: 1, maxLength: 3 }),
    fc.option(fc.tuple(fc.nat({ max: 5 }), segment), { nil: undefined, freq: 2 }),
  )
  .map(([[method, template], id, name, extra]) => {
    const parts = template.replace('{id}', id).replace('{name}', name.join('/')).split('/');
    if (extra) {
      parts.splice(1 + extra[0], 0, extra[1]);
    }
    return { method: method as string, path: parts.join('/') };
  });

const randomRequest = fc.record({
  method: fc.oneof(
    fc.constantFrom('GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH', 'po\u017ft', 'po\ufb06'),
    fc.string(),
  ),
  path: fc.oneof(
    fc.array(segment, { maxLength: 7 }).map((parts) => `/${parts.join('/')}`),
    fc.string({ unit: 'binary', maxLength: 60 }),
  ),
});

const request = fc
  .tuple(
    fc.oneof({ weight: 3, arbitrary: nearRoute }, { weight: 1, arbitrary: randomRequest }),
    versionPrefix,
    query,
    fc.boolean(),
  )
  .map(([{ method, path }, prefix, suffix, lower]) => ({
    method: lower ? method.toLowerCase() : method,
    target: `${prefix}${path}${suffix}`,
  }));

const safeSegment = fc
  .stringMatching(/^[A-Za-z0-9_:@.~-]{1,20}$/)
  .filter((value) => value !== '.' && value !== '..');

describe('Docker API surface fuzz tests', () => {
  it('keeps the documented examples', () => {
    expect(matchDockerApiRequest('get', '/v1.41/containers/abc/json?x=1')).toEqual({
      allowed: true,
      tier: 'read',
    });
    expect(matchDockerApiRequest('GET', '/containers/../info')).toEqual({ allowed: false });
  });

  fcTest.prop([request])(
    'an allowed request fits exactly one route shape once query and version are removed',
    ({ method, target }) => {
      const match = matchDockerApiRequest(method, target);
      if (!match.allowed) {
        return;
      }
      const bare = withoutQuery(target).replace(VERSION_PREFIX, '');
      const shapes = ROUTES.filter(
        ([routeMethod, template]) => routeMethod === asciiUpperCase(method) && fits(template, bare),
      );
      expect(shapes).toHaveLength(1);
      expect(match.tier).toBe(shapes[0][2]);
    },
  );

  fcTest.prop([request])(
    'no allowed target carries traversal, encoded separators, controls or empty segments',
    ({ method, target }) => {
      if (matchDockerApiRequest(method, target).allowed) {
        expectUnambiguousPath(withoutQuery(target));
      }
    },
  );

  fcTest.prop([request])('a normalized path is itself unambiguous', ({ target }) => {
    const path = normalizeDockerApiPath(target);
    if (path !== undefined) {
      expectUnambiguousPath(path);
    }
  });

  fcTest.prop([request])(
    'normalizing again changes nothing unless a second version prefix is there',
    ({ target }) => {
      const once = normalizeDockerApiPath(target);
      if (once === undefined) {
        return;
      }
      expect(normalizeDockerApiPath(once)).toBe(once.replace(VERSION_PREFIX, ''));
    },
  );

  fcTest.prop([request, fc.string({ unit: 'binary', maxLength: 100 })])(
    'the query string never changes the decision',
    ({ method, target }, suffix) => {
      const path = withoutQuery(target);
      expect(matchDockerApiRequest(method, `${path}?${suffix}`)).toEqual(
        matchDockerApiRequest(method, path),
      );
      expect(normalizeDockerApiPath(`${path}?${suffix}`)).toBe(normalizeDockerApiPath(path));
    },
  );

  fcTest.prop([
    fc.constantFrom(...ROUTES),
    safeSegment,
    fc.array(safeSegment, { minLength: 1, maxLength: 4 }),
    fc.option(fc.tuple(fc.nat({ max: 99 }), fc.nat({ max: 99 })), { nil: undefined }),
    query,
  ])(
    'every route stays allowed for plain ids, with or without a version and query',
    ([method, template, tier], id, name, version, suffix) => {
      const prefix = version ? `/v${version[0]}.${version[1]}` : '';
      const path = template.replace('{id}', id).replace('{name}', name.join('/'));
      expect(matchDockerApiRequest(method, `${prefix}${path}${suffix}`)).toEqual({
        allowed: true,
        tier,
      });
    },
  );

  fcTest.prop([
    fc.constantFrom(...ROUTES.filter(([, template]) => template.includes('{'))),
    fc.constantFrom(
      '.',
      '..',
      '%2e',
      '%2e%2E',
      '.%2e',
      'a%2fb',
      'a%5Cb',
      'a%00',
      'a\\b',
      'a b',
      'a\u0080b',
      'a\u00a0b',
      'a\u202eb',
    ),
    versionPrefix,
    query,
  ])(
    'a placeholder filled with traversal or an encoded separator is never allowed',
    ([method, template], value, prefix, suffix) => {
      const path = template.replace('{id}', value).replace('{name}', `repo/${value}`);
      expect(matchDockerApiRequest(method, `${prefix}${path}${suffix}`)).toEqual({
        allowed: false,
      });
    },
  );

  fcTest.prop([
    fc.constantFrom(...ROUTES.filter(([method]) => method === 'POST')),
    fc.constantFrom('po\u017ft', 'po\ufb06', 'PO\ufb05'),
    safeSegment,
  ])(
    'a method that only reads as the route method after case folding is refused',
    ([, template], method, id) => {
      const path = template.replace('{id}', id).replace('{name}', id);
      expect(matchDockerApiRequest(method, path)).toEqual({ allowed: false });
    },
  );

  fcTest.prop([
    fc.string({ unit: 'binary', maxLength: 200 }),
    fc.oneof(
      fc.string({ unit: 'binary', maxLength: 500 }),
      fc
        .tuple(fc.string({ unit: 'binary', minLength: 1, maxLength: 8 }), fc.nat({ max: 2000 }))
        .map(([part, count]) => `/images/${part.repeat(count)}`),
    ),
  ])('neither function throws on any string', (method, target) => {
    expect(() => normalizeDockerApiPath(target)).not.toThrow();
    expect(typeof matchDockerApiRequest(method, target).allowed).toBe('boolean');
  });
});
