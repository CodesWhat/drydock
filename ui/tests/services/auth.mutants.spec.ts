import {
  AuthRequestError,
  acknowledgeApiKeyReview,
  completeLoginChallenge,
  getStrategies,
  getUser,
  loginBasic,
  revokeOtherSessions,
} from '@/services/auth';

function jsonResponse(
  body: unknown,
  init: { ok?: boolean; status?: number; retryAfter?: string | null } = {},
) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: 'Status',
    headers: {
      get: (name: string) => (name === 'Retry-After' ? (init.retryAfter ?? null) : null),
    },
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

describe('auth service mutant guards', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('loginBasic failures', () => {
    it('uses the generic message when the failure body cannot be parsed', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
        status: 500,
        json: vi.fn().mockRejectedValue(new Error('not json')),
      } as unknown as Response);

      await expect(loginBasic('a', 'b')).rejects.toThrow(/^Username or password error$/);
    });

    it('hides the server message on a 401', async () => {
      vi.mocked(fetch).mockResolvedValue(
        jsonResponse({ error: 'Account locked out' }, { ok: false, status: 401 }),
      );

      await expect(loginBasic('a', 'b')).rejects.toThrow(/^Username or password error$/);
    });

    it.each(['unauthorized', 'Unauthorized', 'UNAUTHORIZED'])(
      'maps a %s message on a non-401 failure to the generic message',
      async (message) => {
        vi.mocked(fetch).mockResolvedValue(
          jsonResponse({ error: message }, { ok: false, status: 500 }),
        );

        await expect(loginBasic('a', 'b')).rejects.toThrow(/^Username or password error$/);
      },
    );

    it('surfaces a trimmed server message on a non-401 failure', async () => {
      vi.mocked(fetch).mockResolvedValue(
        jsonResponse({ error: '  Server exploded  ' }, { ok: false, status: 500 }),
      );

      await expect(loginBasic('a', 'b')).rejects.toThrow(/^Server exploded$/);
    });

    it('falls back to the generic message for a blank server message', async () => {
      vi.mocked(fetch).mockResolvedValue(
        jsonResponse({ error: '   ' }, { ok: false, status: 500 }),
      );

      await expect(loginBasic('a', 'b')).rejects.toThrow(/^Username or password error$/);
    });

    it.each([null, 'text', {}, { error: 42 }])(
      'uses the generic message for failure body %j',
      async (body) => {
        vi.mocked(fetch).mockResolvedValue(jsonResponse(body, { ok: false, status: 500 }));

        await expect(loginBasic('a', 'b')).rejects.toThrow(/^Username or password error$/);
      },
    );
  });

  describe('login challenge parsing', () => {
    it.each([null, 'text', {}, { challenge: null }, { challenge: 'x' }])(
      'rejects a 202 body of %j as an unexpected challenge response',
      async (body) => {
        vi.mocked(fetch).mockResolvedValue(jsonResponse(body, { status: 202 }));

        await expect(loginBasic('a', 'b')).rejects.toThrow(/^Unexpected login challenge response$/);
      },
    );
  });

  describe('Retry-After parsing', () => {
    it.each([
      ['5', 5],
      [' 7 ', 7],
      ['x5', undefined],
      ['5x', undefined],
      ['-3', undefined],
      ['', undefined],
      [null, undefined],
    ])('reads Retry-After %j as %s', async (header, expected) => {
      vi.mocked(fetch).mockResolvedValue(
        jsonResponse({}, { ok: false, status: 429, retryAfter: header }),
      );

      const error = await getStrategies().catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(AuthRequestError);
      expect((error as AuthRequestError).retryAfterSeconds).toBe(expected);
    });
  });

  describe('error messages', () => {
    it('reports the status of a failed challenge completion', async () => {
      vi.mocked(fetch).mockResolvedValue(jsonResponse({}, { ok: false, status: 403 }));

      const error = await completeLoginChallenge('id', { code: '123456' }, false).catch(
        (cause: unknown) => cause,
      );

      expect(error).toMatchObject({
        name: 'AuthRequestError',
        message: 'Login challenge failed (403)',
        status: 403,
      });
    });

    it('reports the status of a failed API key review acknowledgement', async () => {
      vi.mocked(fetch).mockResolvedValue(jsonResponse({}, { ok: false, status: 500 }));

      const error = await acknowledgeApiKeyReview().catch((cause: unknown) => cause);

      expect(error).toMatchObject({
        message: 'Unable to finish the review (500)',
        status: 500,
      });
    });

    it('reports the status of a failed session revoke', async () => {
      vi.mocked(fetch).mockResolvedValue(jsonResponse({}, { ok: false, status: 500 }));

      const error = await revokeOtherSessions().catch((cause: unknown) => cause);

      expect(error).toMatchObject({
        message: 'Unable to sign out other sessions (500)',
        status: 500,
      });
    });
  });

  describe('cached user request', () => {
    it('stops sharing an in-flight user request once a login succeeds', async () => {
      let releaseFirst: (response: Response) => void = () => undefined;
      vi.mocked(fetch).mockImplementation((input) => {
        if (input === '/auth/user') {
          if (vi.mocked(fetch).mock.calls.filter(([url]) => url === '/auth/user').length === 1) {
            return new Promise<Response>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return Promise.resolve(jsonResponse({ username: 'second' }));
        }
        return Promise.resolve(jsonResponse({ username: 'alice' }));
      });

      const first = getUser();
      await loginBasic('a', 'b');
      const second = getUser();

      expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/auth/user')).toHaveLength(2);
      await expect(second).resolves.toStrictEqual({ username: 'second' });

      releaseFirst(jsonResponse({ username: 'first' }));
      await expect(first).resolves.toStrictEqual({ username: 'first' });
    });
  });
});
