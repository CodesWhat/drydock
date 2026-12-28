import type { Request, Response } from 'express';
import {
  getAuditActor,
  getAuditActorIdentityId,
  getAuditActorRole,
  runWithAuditActor,
} from '../store/audit-actor.js';
import {
  bindAuditActor,
  getAuditActorForRequest,
  getAuditActorIdentityIdForRequest,
  getAuditRoleForRequest,
} from './audit-actor.js';
import type { AuthenticatedPrincipal } from './principal.js';

const identity = { subjectId: 's', providerId: 'basic.one', assurance: 'password', issuedAt: 1 };
const req = (principal?: unknown) => ({ principal }) as unknown as Request;

describe('getAuditActorForRequest', () => {
  test.each<[string, AuthenticatedPrincipal | undefined, string | undefined]>([
    ['no principal', undefined, undefined],
    ['a session', { kind: 'session', username: ' alice ' }, 'alice'],
    ['basic auth', { kind: 'basic', username: 'bob', identity } as never, 'bob'],
    ['oidc', { kind: 'oidc', username: 'carol@example.com' }, 'carol@example.com'],
    ['anonymous', { kind: 'anonymous', username: 'anonymous' }, 'anonymous'],
    [
      'an api key',
      { kind: 'api-key', username: 'ci', keyId: 'k1', scopes: [], parentKeyId: null },
      'api-key:ci',
    ],
    [
      'an api key with a blank name',
      { kind: 'api-key', username: '  ', keyId: 'k2', scopes: [], parentKeyId: null },
      'api-key:k2',
    ],
    ['a blank username', { kind: 'session', username: '   ' }, undefined],
    ['a missing username', { kind: 'session' } as never, undefined],
  ])('names the actor for %s', (_label, principal, expected) => {
    expect(getAuditActorForRequest(req(principal))).toBe(expected);
  });

  test('treats a principal without a username as blank', () => {
    expect(getAuditActorForRequest(req({ kind: 'session' }))).toBeUndefined();
    expect(
      getAuditActorForRequest(req({ kind: 'api-key', keyId: 'k3', scopes: [], parentKeyId: null })),
    ).toBe('api-key:k3');
  });

  test('truncates an overlong username', () => {
    expect(
      getAuditActorForRequest(req({ kind: 'session', username: 'x'.repeat(500) })),
    ).toHaveLength(200);
  });
});

describe('getAuditRoleForRequest', () => {
  test('is undefined with no principal', () => {
    expect(getAuditRoleForRequest(req())).toBeUndefined();
  });

  test('is the role a person holds', () => {
    expect(
      getAuditRoleForRequest(req({ kind: 'anonymous', username: 'anonymous', role: 'operator' })),
    ).toBe('operator');
  });
});

describe('getAuditActorIdentityIdForRequest', () => {
  test.each<[string, unknown, string | undefined]>([
    ['no principal', undefined, undefined],
    ['an OIDC bearer principal', { kind: 'oidc', username: 'carol', identityId: 'id-c' }, 'id-c'],
    [
      'an OIDC session',
      { kind: 'session', username: 'carol', identity: { type: 'oidc', identityId: 'id-c' } },
      'id-c',
    ],
    ['an OIDC login that predates identities', { kind: 'oidc', username: 'carol' }, undefined],
    [
      'a local session',
      { kind: 'session', username: 'bob', identity: { type: 'local' } },
      undefined,
    ],
    ['a legacy session', { kind: 'session', username: 'bob' }, undefined],
    ['basic auth', { kind: 'basic', username: 'bob', identity }, undefined],
  ])('is %s', (_label, principal, expected) => {
    expect(getAuditActorIdentityIdForRequest(req(principal))).toBe(expected);
  });
});

describe('bindAuditActor', () => {
  test('binds the OIDC identity id beside the unchanged actor text', () => {
    let seenActor: string | undefined;
    let seenIdentity: string | undefined;
    bindAuditActor(
      req({ kind: 'oidc', username: 'carol@example.com', identityId: 'id-c' }),
      {} as Response,
      () => {
        seenActor = getAuditActor();
        seenIdentity = getAuditActorIdentityId();
      },
    );
    expect(seenActor).toBe('carol@example.com');
    expect(seenIdentity).toBe('id-c');
  });

  test('binds no identity id for a local user', () => {
    let seen: string | undefined = 'unset';
    bindAuditActor(req({ kind: 'session', username: 'alice' }), {} as Response, () => {
      seen = getAuditActorIdentityId();
    });
    expect(seen).toBeUndefined();
  });

  test('binds the actor for the rest of the request, including async continuations', async () => {
    let seen: string | undefined;
    const next = vi.fn(async () => {
      await Promise.resolve();
      seen = getAuditActor();
    });
    bindAuditActor(req({ kind: 'session', username: 'alice' }), {} as Response, next);
    await vi.waitFor(() => expect(seen).toBe('alice'));
    expect(getAuditActor()).toBeUndefined();
  });

  test('binds the role the person holds alongside the actor', () => {
    let seen: string | undefined;
    bindAuditActor(
      req({ kind: 'anonymous', username: 'anonymous', role: 'viewer' }),
      {} as Response,
      () => {
        seen = getAuditActorRole();
      },
    );
    expect(seen).toBe('viewer');
  });

  test('binds no role for an API key', () => {
    let seen: string | undefined = 'unset';
    bindAuditActor(
      req({ kind: 'api-key', username: 'ci', keyId: 'k1', scopes: [], parentKeyId: null }),
      {} as Response,
      () => {
        seen = getAuditActorRole();
      },
    );
    expect(seen).toBeUndefined();
  });

  test('leaves an already bound actor untouched for an unauthenticated request', () => {
    let seen: string | undefined;
    runWithAuditActor('outer', () => {
      bindAuditActor(req(), {} as Response, () => {
        seen = getAuditActor();
      });
    });
    expect(seen).toBe('outer');
  });

  test('leaves the actor unset for an unauthenticated request', () => {
    let seen: string | undefined = 'unset';
    const next = vi.fn(() => {
      seen = getAuditActor();
    });
    bindAuditActor(req(), {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(seen).toBeUndefined();
  });
});
