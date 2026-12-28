import { createMockRequest, createMockResponse } from '../test/helpers.js';

const { mockGetContainer, mockRecordAuthzDenial } = vi.hoisted(() => ({
  mockGetContainer: vi.fn(),
  mockRecordAuthzDenial: vi.fn(),
}));

vi.mock('../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('./authz-denial.js', () => ({ recordAuthzDenial: mockRecordAuthzDenial }));

import {
  RESTRICTED_KEY_DENIAL_SCOPE,
  RESTRICTED_KEY_DENIED_MESSAGE,
  restrictedKeyGuard,
} from './restricted-key-guard.js';

const IN_SCOPE = { id: 'inscope', name: 'web', watcher: 'local', agent: 'edge-a', labels: {} };
const OUT_OF_SCOPE = {
  id: 'outofscope',
  name: 'db',
  watcher: 'local',
  agent: 'edge-b',
  labels: {},
};

function keyPrincipal(restrictions?: Record<string, string[]>) {
  return {
    kind: 'api-key',
    username: 'bot',
    keyId: 'abcdef012345',
    scopes: ['admin'],
    parentKeyId: null,
    ...(restrictions ? { restrictions } : {}),
  };
}

const RESTRICTED = keyPrincipal({ agents: ['edge-a'] });

function run(method: string, path: string, principal: unknown = RESTRICTED) {
  const req = createMockRequest({ method, path, principal });
  const res = createMockResponse();
  const next = vi.fn();
  restrictedKeyGuard(req, res, next);
  return { req, res, next };
}

function bodyOf(res: ReturnType<typeof createMockResponse>) {
  return (res.json as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0];
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetContainer.mockImplementation((id: string) =>
    [IN_SCOPE, OUT_OF_SCOPE].find((container) => container.id === id),
  );
});

describe('callers the guard does not apply to', () => {
  test.each([
    ['a session', { kind: 'session', username: 'scott' }],
    ['basic auth', { kind: 'basic', username: 'scott' }],
    ['an OIDC bearer', { kind: 'oidc', username: 'scott' }],
    ['anonymous access', { kind: 'anonymous', username: 'anonymous' }],
    ['an unrestricted key', keyPrincipal()],
    ['no principal at all', null],
  ])('%s passes through every route untouched', (_label, principal) => {
    for (const [method, path] of [
      ['GET', '/containers'],
      ['GET', '/containers/outofscope'],
      ['GET', '/settings'],
      ['GET', '/events/ui'],
      ['DELETE', '/api-keys/abcdef012345'],
    ]) {
      const { res, next } = run(method, path, principal);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    }
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(mockRecordAuthzDenial).not.toHaveBeenCalled();
  });
});

describe('a restricted key on a restriction-aware route', () => {
  test.each([
    ['GET', '/containers'],
    ['GET', '/containers/'],
    ['POST', '/containers/update'],
    ['POST', '/api-keys'],
  ])('%s %s goes on to the handler, which applies the restrictions', (method, path) => {
    const { res, next } = run(method, path);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(mockGetContainer).not.toHaveBeenCalled();
  });

  test.each([
    ['GET', '/containers/inscope'],
    ['DELETE', '/containers/inscope'],
    ['GET', '/containers/inscope/stats'],
    ['GET', '/containers/inscope/stats/stream'],
    ['GET', '/containers/inscope/intermediate-release-notes'],
    ['GET', '/containers/inscope/release-notes'],
    ['GET', '/containers/inscope/update-operations'],
    ['GET', '/containers/inscope/triggers'],
    ['GET', '/containers/inscope/effective-policy'],
    ['POST', '/containers/inscope/triggers/docker/update'],
    ['POST', '/containers/inscope/triggers/docker/update/edge-a'],
    ['PATCH', '/containers/inscope/update-policy'],
    ['POST', '/containers/inscope/watch'],
    ['GET', '/containers/inscope/vulnerabilities'],
    ['GET', '/containers/inscope/sbom'],
    ['POST', '/containers/inscope/scan'],
    ['GET', '/containers/inscope/logs'],
    ['POST', '/containers/inscope/start'],
    ['POST', '/containers/inscope/stop'],
    ['POST', '/containers/inscope/restart'],
    ['POST', '/containers/inscope/update'],
    ['GET', '/containers/inscope/'],
    ['GET', '/CONTAINERS/inscope/LOGS'],
  ])('%s %s reaches the handler for a container inside the restrictions', (method, path) => {
    const { res, next } = run(method, path);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(mockGetContainer).toHaveBeenCalledWith('inscope');
  });

  test('a container outside the restrictions answers exactly like one that does not exist', () => {
    const outside = run('GET', '/containers/outofscope/logs');
    const missing = run('GET', '/containers/doesnotexist/logs');

    for (const result of [outside, missing]) {
      expect(result.next).not.toHaveBeenCalled();
      expect(result.res.status).toHaveBeenCalledWith(404);
      expect(bodyOf(result.res)).toEqual({ error: 'Container not found', code: 'not-found' });
    }
    expect(mockRecordAuthzDenial).not.toHaveBeenCalled();
  });

  test.each([
    ['GET', '/containers/outofscope'],
    ['DELETE', '/containers/outofscope'],
    ['GET', '/containers/outofscope/stats'],
    ['GET', '/containers/outofscope/stats/stream'],
    ['GET', '/containers/outofscope/vulnerabilities'],
    ['GET', '/containers/outofscope/triggers'],
    ['POST', '/containers/outofscope/triggers/docker/update'],
    ['PATCH', '/containers/outofscope/update-policy'],
    ['POST', '/containers/outofscope/start'],
    ['POST', '/containers/outofscope/update'],
    ['GET', '/containers/outofscope/release-notes'],
    ['GET', '/containers/outofscope/update-operations'],
  ])('%s %s is a 404 for a container outside the restrictions', (method, path) => {
    const { res, next } = run(method, path);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('an id with a malformed percent-escape is a 404, not a thrown URIError', () => {
    const { res, next } = run('GET', '/containers/%E0%A4%A');

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockGetContainer).not.toHaveBeenCalled();
  });

  test('looks the id up as Express would decode it', () => {
    run('GET', '/containers/a%20b');

    expect(mockGetContainer).toHaveBeenCalledWith('a b');
  });
});

describe('a restricted key on any other route (default deny)', () => {
  test.each([
    // The container routers' own non-by-id routes.
    ['GET', '/containers/summary'],
    ['GET', '/containers/recent-status'],
    ['GET', '/containers/stats'],
    ['GET', '/containers/groups'],
    ['GET', '/containers/backups'],
    ['GET', '/containers/dependencies'],
    ['GET', '/containers/security/vulnerabilities'],
    ['POST', '/containers/scan-all'],
    ['POST', '/containers/watch'],
    ['GET', '/containers/scan-all'],
    ['DELETE', '/containers/scan-all'],
    ['GET', '/containers/watch'],
    ['DELETE', '/containers/watch'],
    // By-id routes outside this slice.
    ['GET', '/containers/inscope/backups'],
    ['POST', '/containers/inscope/backups'],
    ['GET', '/containers/inscope/label-overrides'],
    ['PATCH', '/containers/inscope/label-overrides'],
    ['DELETE', '/containers/inscope/label-overrides'],
    ['POST', '/containers/inscope/preview'],
    ['POST', '/containers/inscope/update-chain-preview'],
    ['POST', '/containers/inscope/env/reveal'],
    // Verbs the aware routes do not take.
    ['HEAD', '/containers'],
    ['POST', '/containers'],
    ['PUT', '/containers/inscope'],
    ['POST', '/containers/inscope'],
    ['PATCH', '/containers/inscope/logs'],
    ['GET', '/containers/update'],
    // Shapes Express would not route to an aware handler.
    ['GET', '/containers//inscope'],
    ['GET', '/containers/inscope/logs/extra'],
    ['GET', '/containers/inscope/unknown'],
    ['GET', '/containers/inscope/triggers/docker'],
    // Everything outside /containers.
    ['GET', '/events/ui'],
    ['GET', '/stats/summary'],
    ['GET', '/images'],
    ['GET', '/agents'],
    ['GET', '/watchers'],
    ['GET', '/settings'],
    ['PATCH', '/settings'],
    ['GET', '/audit'],
    ['GET', '/store'],
    ['GET', '/log'],
    ['GET', '/app'],
    ['GET', '/group-policies'],
    ['GET', '/api-keys'],
    ['DELETE', '/api-keys/abcdef012345'],
    ['GET', '/users'],
    ['GET', '/does-not-exist'],
    ['GET', '/'],
  ])('%s %s is refused with 403 and audited', (method, path) => {
    const { res, next } = run(method, path);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res)).toEqual({ error: RESTRICTED_KEY_DENIED_MESSAGE, code: 'forbidden' });
    expect(mockRecordAuthzDenial).toHaveBeenCalledTimes(1);
    expect(mockRecordAuthzDenial.mock.calls[0][1]).toEqual({ scope: RESTRICTED_KEY_DENIAL_SCOPE });
    expect(mockGetContainer).not.toHaveBeenCalled();
  });

  test('audits against the request that was refused', () => {
    const { req } = run('GET', '/audit');

    expect(mockRecordAuthzDenial.mock.calls[0][0]).toBe(req);
  });
});
