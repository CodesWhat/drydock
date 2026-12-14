const { mockRecordAuditEvent, mockRecordAuthzDenied, mockWarn, childArgs } = vi.hoisted(() => ({
  childArgs: [] as unknown[],
  mockWarn: vi.fn(),
  mockRecordAuditEvent: vi.fn(),
  mockRecordAuthzDenied: vi.fn(),
}));

vi.mock('../log/index.js', () => ({
  default: {
    child: (bindings: unknown) => {
      childArgs.push(bindings);
      return { warn: mockWarn, info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    },
  },
}));
vi.mock('./audit-events.js', () => ({ recordAuditEvent: mockRecordAuditEvent }));
vi.mock('../prometheus/auth.js', () => ({ recordAuthzDenied: mockRecordAuthzDenied }));

import {
  _resetAuthzDenialStateForTests,
  API_KEY_ROLE_LABEL,
  recordAuthzDenial,
} from './authz-denial.js';

const person = (role: string, username = 'vera') => ({
  principal: { kind: 'anonymous', username, role },
  method: 'POST',
  baseUrl: '/api/v1/containers',
  route: { path: '/:id/update' },
});

beforeEach(() => {
  vi.clearAllMocks();
  _resetAuthzDenialStateForTests();
});

describe('recordAuthzDenial', () => {
  test('a failing audit write never throws into the request', () => {
    mockRecordAuditEvent.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(() => recordAuthzDenial(person('viewer') as never, { scope: 'admin' })).not.toThrow();
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    expect(mockRecordAuthzDenied).toHaveBeenCalled();
  });

  test('counts the refusal and audits it with actor, role, route and the missed floor', () => {
    recordAuthzDenial(person('viewer') as never, {
      scope: 'containers:update',
      requiredRole: 'operator',
    });

    expect(mockRecordAuthzDenied).toHaveBeenCalledWith('containers:update', 'viewer');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith({
      action: 'auth-denied',
      status: 'error',
      containerName: 'authorization',
      details:
        'POST /api/v1/containers/:id/update; scope=containers:update; role=viewer; requiredRole=operator',
      actor: 'vera',
      actorRole: 'viewer',
    });
  });

  test('adds the OIDC identity id to the row and leaves the actor text as it was', () => {
    recordAuthzDenial(
      {
        principal: { kind: 'oidc', username: 'vera', role: 'viewer', identityId: 'id-vera' },
        method: 'POST',
        baseUrl: '/api/v1/containers',
        route: { path: '/:id/update' },
      } as never,
      { scope: 'containers:update', requiredRole: 'operator' },
    );

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'vera', actorRole: 'viewer', actorIdentityId: 'id-vera' }),
    );
  });

  test('audits a local user with no identity id', () => {
    recordAuthzDenial(person('viewer') as never, { scope: 'containers:update' });
    expect(mockRecordAuditEvent.mock.calls[0][0]).not.toHaveProperty('actorIdentityId');
  });

  test('audits an API key refusal under the api-key role label with no actor role', () => {
    recordAuthzDenial(
      {
        principal: {
          kind: 'api-key',
          username: 'ci',
          keyId: 'k1',
          scopes: ['read'],
          parentKeyId: null,
        },
        method: 'GET',
        baseUrl: '/api/v1/settings',
        route: { path: '/' },
      } as never,
      { scope: 'admin' },
    );

    expect(mockRecordAuthzDenied).toHaveBeenCalledWith('admin', API_KEY_ROLE_LABEL);
    const event = mockRecordAuditEvent.mock.calls[0][0];
    expect(event.actor).toBe('api-key:ci');
    expect(event).not.toHaveProperty('actorRole');
    expect(event.details).toBe('GET /api/v1/settings; scope=admin; role=api-key');
  });

  test('falls back to a placeholder route when the request has none', () => {
    recordAuthzDenial(
      { principal: { kind: 'anonymous', username: 'x', role: 'viewer' } } as never,
      { scope: 'admin' },
    );
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toBe(
      'UNKNOWN ; scope=admin; role=viewer',
    );
  });

  test('names a refusal that happens before routing by its path, without the query string', () => {
    recordAuthzDenial(
      {
        principal: { kind: 'anonymous', username: 'vera', role: 'viewer' },
        method: 'POST',
        originalUrl: '/api/v1/containers/abc/update?x=1',
      } as never,
      { scope: 'csrf' },
    );
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toBe(
      'POST /api/v1/containers/abc/update; scope=csrf; role=viewer',
    );
  });

  test('throttles a pre-routing refusal on the mount, not the path an attacker picked', () => {
    const base = {
      principal: { kind: 'anonymous', username: 'vera', role: 'viewer' },
      method: 'POST',
      baseUrl: '/api/v1',
    };
    recordAuthzDenial({ ...base, originalUrl: '/api/v1/a' } as never, { scope: 'csrf' });
    recordAuthzDenial({ ...base, originalUrl: '/api/v1/b' } as never, { scope: 'csrf' });
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toContain('POST /api/v1/a;');
  });

  test('falls back to the mount path when there is no matched route or original url', () => {
    recordAuthzDenial(
      {
        principal: { kind: 'anonymous', username: 'a', role: 'viewer' },
        method: 'PUT',
        baseUrl: '/api/v1/x',
      } as never,
      { scope: 'csrf' },
    );
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toContain('PUT /api/v1/x;');
  });

  test('names a matched route that has no mount path', () => {
    recordAuthzDenial(
      {
        principal: { kind: 'anonymous', username: 'a', role: 'viewer' },
        method: 'POST',
        route: { path: '/:id/stop' },
      } as never,
      { scope: 'admin' },
    );
    expect(mockRecordAuditEvent.mock.calls[0][0].details).toContain('POST /:id/stop;');
  });

  test('audits a denial with no named actor and no role', () => {
    recordAuthzDenial({ method: 'GET' } as never, { scope: 'admin' });
    const event = mockRecordAuditEvent.mock.calls[0][0];
    expect(event).not.toHaveProperty('actor');
    expect(event).not.toHaveProperty('actorRole');
  });

  test('counts every refusal but audits an actor and route once a minute', () => {
    const req = person('viewer') as never;
    recordAuthzDenial(req, { scope: 'admin' }, 1_000);
    recordAuthzDenial(req, { scope: 'admin' }, 30_000);
    recordAuthzDenial(req, { scope: 'admin' }, 60_999);

    expect(mockRecordAuthzDenied).toHaveBeenCalledTimes(3);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1);

    recordAuthzDenial(req, { scope: 'admin' }, 61_000);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);
  });

  test('audits a different actor or route separately', () => {
    recordAuthzDenial(person('viewer', 'vera') as never, { scope: 'admin' }, 1_000);
    recordAuthzDenial(person('viewer', 'victor') as never, { scope: 'admin' }, 1_001);
    recordAuthzDenial(
      { ...person('viewer'), route: { path: '/:id/stop' } } as never,
      { scope: 'admin' },
      1_002,
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(3);
  });

  test('stays bounded: expired entries are swept, then the oldest is dropped', () => {
    for (let i = 0; i < 1000; i += 1) {
      recordAuthzDenial(person('viewer', `u${i}`) as never, { scope: 'admin' }, 1_000);
    }
    // Everything is expired by now, so the sweep makes room.
    recordAuthzDenial(person('viewer', 'late') as never, { scope: 'admin' }, 100_000);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1001);

    // Refill inside one window so nothing expires, forcing the oldest out.
    _resetAuthzDenialStateForTests();
    mockRecordAuditEvent.mockClear();
    for (let i = 0; i < 1000; i += 1) {
      recordAuthzDenial(person('viewer', `u${i}`) as never, { scope: 'admin' }, 1_000 + i);
    }
    recordAuthzDenial(person('viewer', 'extra') as never, { scope: 'admin' }, 5_000);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1001);
    // u0 was evicted, so it audits again inside its window; u999 is still tracked.
    recordAuthzDenial(person('viewer', 'u0') as never, { scope: 'admin' }, 5_001);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1002);
    recordAuthzDenial(person('viewer', 'u999') as never, { scope: 'admin' }, 5_002);
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(1002);
  });

  test('logs under the authz-denial component', () => {
    expect(childArgs).toContainEqual({ component: 'authz-denial' });
  });

  test('does not share a throttle slot between an unnamed actor and one named like the fallback text', () => {
    const route = { method: 'POST', baseUrl: '/api/v1/containers', route: { path: '/:id/stop' } };
    recordAuthzDenial({ ...route } as never, { scope: 'admin' }, 1_000);
    recordAuthzDenial(
      {
        ...route,
        principal: { kind: 'anonymous', username: 'Stryker was here!', role: 'viewer' },
      } as never,
      { scope: 'admin' },
      1_001,
    );
    expect(mockRecordAuditEvent).toHaveBeenCalledTimes(2);
  });
});
