import { createMockResponse } from '../test/helpers.js';
import { refuseAnonymousEnrollment } from './anonymous-enrollment.js';
import type { AuthenticatedPrincipal } from './principal.js';

describe('refuseAnonymousEnrollment', () => {
  test('answers an anonymous principal with 403, the reason and what it tried to do', () => {
    const res = createMockResponse();

    const refused = refuseAnonymousEnrollment(
      { principal: { kind: 'anonymous', username: 'anonymous' } },
      res,
      'register agent keys',
    );

    expect(refused).toBe(true);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Anonymous access cannot register agent keys. Sign in as a named user and try again.',
      details: { reason: 'anonymous-enrollment' },
      code: 'forbidden',
    });
  });

  test.each<[string, AuthenticatedPrincipal | undefined]>([
    ['a session', { kind: 'session', username: 'scott' }],
    ['an OIDC bearer', { kind: 'oidc', username: 'scott' }],
    [
      'an API key',
      { kind: 'api-key', username: 'ci', keyId: 'k1', scopes: ['admin'], parentKeyId: null },
    ],
    ['nobody', undefined],
  ])('lets %s through and sends nothing', (_name, principal) => {
    const res = createMockResponse();

    expect(refuseAnonymousEnrollment({ principal }, res, 'register agent keys')).toBe(false);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});
