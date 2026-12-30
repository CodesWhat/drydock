vi.mock('../log/index.js', () => ({ default: { warn: vi.fn(), child: vi.fn() } }));

import {
  createManagementSessionGate,
  guarded,
  isAllowedTransport,
  parseReauthBody,
} from './totp-management.js';

function response(headersSent: boolean) {
  const res = { headersSent, status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
}

describe('guarded', () => {
  test('answers 503 with a fixed body when a handler throws', async () => {
    const res = response(false);
    guarded(() => {
      throw Object.assign(new Error('secret detail'), { code: 'SQLITE_ERROR' });
    })({} as never, res as never, vi.fn());
    await vi.waitFor(() => expect(res.status).toHaveBeenCalledWith(503));
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('secret detail');
  });

  test('leaves a response that has already started alone', async () => {
    const res = response(true);
    const handler = vi.fn(() => Promise.reject(new Error('late')));
    guarded(handler)({} as never, res as never, vi.fn());
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('the management session gate: transport', () => {
  const principal = {
    kind: 'session',
    username: 'scott',
    identity: {
      type: 'local',
      subjectId: 's'.repeat(64),
      providerId: 'basic.default',
      assurance: 'totp',
      factorVersion: 1,
      issuedAt: 1,
    },
  };

  function run(remoteAddress: string | undefined, allowPlainHttp = false) {
    const res = { locals: {}, set: vi.fn(), status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    createManagementSessionGate({ allowPlainHttp })(
      {
        method: 'POST',
        principal,
        secure: false,
        headers: { host: 'localhost:3000' },
        socket: { remoteAddress },
      } as never,
      res as never,
      next,
    );
    return { res, next };
  }

  test('an IPv4-mapped loopback peer counts as local', () => {
    expect(run('::ffff:127.0.0.1').next).toHaveBeenCalled();
  });

  test.each([['10.0.0.5'], ['::ffff:10.0.0.5'], [undefined]])(
    'a peer of %s is not local',
    (address) => {
      const { res, next } = run(address);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    },
  );

  test.each([['10.0.0.5'], ['::ffff:10.0.0.5'], [undefined]])(
    'with plain HTTP allowed, a peer of %s gets through',
    (address) => {
      const { res, next } = run(address, true);
      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    },
  );
});

describe('what counts as a loopback client', () => {
  const request = (remoteAddress: string, host = 'localhost') =>
    ({ secure: false, headers: { host }, socket: { remoteAddress } }) as never;

  test.each([['127.0.0.1'], ['127.100.100.100'], ['::1']])('a peer of %s', (address) => {
    expect(isAllowedTransport(request(address), false)).toBe(true);
  });

  test.each([['127.100.100.100'], ['127.0.0.1:3000'], ['[::1]:3000']])(
    'a Host header of %s',
    (host) => {
      expect(isAllowedTransport(request('127.0.0.1', host), false)).toBe(true);
    },
  );

  test.each([['evil127.0.0.1'], ['127.0.0.1.example.com'], ['10.127.0.0.1']])(
    'a Host header of %s is not loopback',
    (host) => {
      expect(isAllowedTransport(request('127.0.0.1', host), false)).toBe(false);
    },
  );

  test('a request with no socket is not local', () => {
    expect(
      isAllowedTransport({ secure: false, headers: { host: 'localhost' } } as never, false),
    ).toBe(false);
  });
});

describe('the management session gate: no session', () => {
  test.each([['GET'], ['POST']])('a %s with no principal is a 403 that says why', (method) => {
    const res = { locals: {}, set: vi.fn(), status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    const next = vi.fn();

    createManagementSessionGate({ allowPlainHttp: true })(
      { method, headers: {} } as never,
      res as never,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Two-factor management requires a signed-in session' }),
    );
  });
});

describe('parseReauthBody', () => {
  test.each([[null], [undefined], ['password'], [5], [['password']]])(
    'refuses a body of %j',
    (body) => {
      expect(parseReauthBody(body)).toBeUndefined();
    },
  );

  test('refuses an empty password', () => {
    expect(parseReauthBody({ password: '' })).toBeUndefined();
  });

  test('takes a password of up to 1024 characters', () => {
    expect(parseReauthBody({ password: 'p'.repeat(1024) })).toEqual({ password: 'p'.repeat(1024) });
    expect(parseReauthBody({ password: 'p'.repeat(1025) })).toBeUndefined();
  });

  test.each([
    ['code', 'totp'],
    ['recoveryCode', 'recovery'],
  ])('takes a %s of up to 64 characters', (field, kind) => {
    expect(parseReauthBody({ password: 'p', [field]: '1'.repeat(64) })).toEqual({
      password: 'p',
      proof: { kind, value: '1'.repeat(64) },
    });
    expect(parseReauthBody({ password: 'p', [field]: '1'.repeat(65) })).toBeUndefined();
  });
});
