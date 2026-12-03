import { createUser, deleteUser, listUsers, UsersHttpError, updateUser } from '@/services/users';

const view = {
  id: 'abc',
  username: 'alice',
  role: 'viewer',
  disabled: false,
  source: 'database',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  twoFactor: false,
};

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    headers: { get: () => 'application/json' },
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('users service', () => {
  it('lists users from the data envelope', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: [view] }));

    await expect(listUsers()).resolves.toStrictEqual([view]);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/users', { credentials: 'include' });
  });

  it('returns an empty list when the envelope has no data array', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    await expect(listUsers()).resolves.toStrictEqual([]);
  });

  it('posts a create with only the three fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse(view, { status: 201 }));

    await createUser({ username: 'alice', password: 'correct horse 12', role: 'viewer' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/users');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toStrictEqual({
      username: 'alice',
      password: 'correct horse 12',
      role: 'viewer',
    });
  });

  it('rejects a failed create with the status and conflict reason', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: 'taken', details: { reason: 'username-taken' } },
        { ok: false, status: 409 },
      ),
    );

    const error = await createUser({ username: 'alice', password: 'pw', role: 'viewer' }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(UsersHttpError);
    expect(error).toMatchObject({ status: 409, reason: 'username-taken', message: 'taken' });
  });

  it('patches by encoded id', async () => {
    fetchMock.mockResolvedValue(jsonResponse(view));

    await updateUser('a/b', { disabled: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/users/a%2Fb');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toStrictEqual({ disabled: true });
  });

  it('resolves a 204 delete without reading a body', async () => {
    const response = { ok: true, status: 204, json: vi.fn() } as unknown as Response;
    fetchMock.mockResolvedValue(response);

    await expect(deleteUser('abc')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
    expect(response.json).not.toHaveBeenCalled();
  });

  it.each(['username-taken', 'managed-by-environment', 'self-modification', 'last-admin'])(
    'keeps the %s reason on a 409',
    async (reason) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ error: 'nope', details: { reason } }, { ok: false, status: 409 }),
      );

      const error = await updateUser('abc', { role: 'admin' }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UsersHttpError);
      expect(error).toMatchObject({ status: 409, reason, message: 'nope' });
    },
  );

  it('drops an unknown 409 reason and keeps the status on a 404', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'x', details: { reason: 'weird' } }, { ok: false, status: 409 }),
    );
    const conflict = await deleteUser('abc').catch((e: unknown) => e);
    expect((conflict as UsersHttpError).reason).toBeUndefined();

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'User not found' }, { ok: false, status: 404 }),
    );
    const missing = await deleteUser('abc').catch((e: unknown) => e);
    expect(missing).toMatchObject({ status: 404, message: 'User not found' });
  });

  it('falls back to a status message when the body is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockRejectedValue(new Error('bad')),
    } as unknown as Response);

    await expect(listUsers()).rejects.toThrow(/HTTP 500/);
  });
});
